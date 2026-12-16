// Recycle bin. Off unless config.recycleBin is true. While it is on, a Bot's
// delete does not unlink a file the Bot is allowed to change: the file moves
// into <home>/trash. The move runs in the host process, so it only accepts a
// path inside the Session's working folder or its extra folders. Anything
// outside stays put, and a delete whose paths cannot be read literally is
// refused instead of being handed to the real tool.
import { randomBytes } from 'node:crypto'
import { cp, lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { analyzeShell } from './approval-review.js'
import { expandHome, within } from './folders.js'
import { unquote } from './text.js'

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
const PATCH_HEADER = /^(\s*)\*\*\*\s+(Begin Patch|End Patch|Add File|Update File|Delete File|Move to):\s*(.*)$/
const MAX_SHELL_DEPTH = 4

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

function peel(tokens) {
  let i = 0
  while (i < tokens.length) {
    const text = tokens[i].text
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) { i += 1; continue }
    const name = commandName(text)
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
      while (i < tokens.length) {
        const item = tokens[i].text
        if (item === '--') { i += 1; break }
        if (item.startsWith('-') && item !== '-') {
          i += /^-(u|C|S)$/.test(item) ? 2 : 1
          continue
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(item)) { i += 1; continue }
        break
      }
      continue
    }
    return { name, rest: tokens.slice(i + 1) }
  }
  return { name: undefined, rest: [] }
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
  const peeled = peel(tokens)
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

// What a shell command would delete. `passthrough` keeps the real tool.
// `trash` is only explicit paths. `refuse` is a delete this module will not run.
export function classifyCommand(command, { tool = 'bash' } = {}, depth = 0) {
  if (depth > MAX_SHELL_DEPTH) return refuse('a nested delete was too deep to check, so it was not run')
  if (typeof command !== 'string' || command.trim() === '') return passthrough()
  const segments = analyzeShell(command).segments ?? []
  if (segments.length === 0) return passthrough()
  const ops = []
  let other = false
  for (const segment of segments) {
    const decision = classifySegment(segment, tool, depth)
    if (decision.action === 'refuse') return decision
    if (decision.action === 'trash') ops.push(...decision.ops)
    else other = true
  }
  if (ops.length === 0) return passthrough()
  if (other) return refuse('a delete is mixed with other commands; run the delete on its own so it can go to the recycle bin')
  return { action: 'trash', ops }
}

// Delete File sections of an apply_patch body, and the patch with those sections removed.
export function splitPatchDeletes(input) {
  const lines = String(input ?? '').split(/\r?\n/)
  const deletes = []
  const kept = []
  for (const line of lines) {
    const match = PATCH_HEADER.exec(line)
    if (match?.[2] === 'Delete File') {
      const path = unquote(match[3])
      if (path !== '') deletes.push(path)
      continue
    }
    kept.push(line)
  }
  const hasOtherOps = kept.some(line => {
    const match = PATCH_HEADER.exec(line)
    return match !== null && match[2] !== 'Begin Patch' && match[2] !== 'End Patch'
  })
  return { deletes, input: kept.join('\n'), hasOtherOps }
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

function cwdOf(rt, exec) {
  const args = exec.arguments ?? {}
  if (typeof args.workdir === 'string' && args.workdir !== '') return args.workdir
  if (typeof args.cwd === 'string' && args.cwd !== '') return args.cwd
  const session = exec.agent?.session
  if (typeof session?.header?.cwd === 'string' && session.header.cwd !== '') return session.header.cwd
  const id = session?.id ?? exec.agent?.id
  return rt.sessionFolder?.(session ?? { id })
}

async function realRoots(paths) {
  const roots = []
  for (const path of paths) {
    if (typeof path !== 'string' || path === '') continue
    const real = await realpath(path).catch(() => undefined)
    if (real !== undefined && !roots.includes(real)) roots.push(real)
  }
  return roots
}

async function rootsFor(rt, exec) {
  const session = exec.agent?.session ?? { id: exec.agent?.id }
  const id = session.id ?? exec.agent?.id
  const extras = typeof rt.extraDirsOfSession === 'function' ? rt.extraDirsOfSession(id) : []
  const extraList = Array.isArray(extras) ? extras : []
  const folder = rt.sessionFolder?.(session)
  // A tool workdir/cwd only resolves relative paths. Allowed roots are the host
  // session folder and extra dirs; the session header cwd is only a fallback.
  if (typeof folder === 'string' && folder !== '') return realRoots([folder, ...extraList])
  return realRoots([session?.header?.cwd, ...extraList])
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
  await mkdir(join(dir, 'payload'), { recursive: true })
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

async function recyclePath(token, op, { cwd, roots, trashRoot, tool, sessionId, now }) {
  const absPath = resolve(cwd, expandHome(token))
  let parentReal
  try {
    parentReal = await realpath(dirname(absPath))
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (op.force) return { missing: true, from: absPath }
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
      if (op.force) return { missing: true, from: absPath }
      throw new Error(`cannot remove ${token}: No such file or directory`)
    }
    throw error
  }
  if (info.isDirectory() && !info.isSymbolicLink()) {
    if (!op.recursive && !op.dirOnly) throw new Error(`cannot remove ${token}: Is a directory`)
    if (op.dirOnly && !op.recursive) {
      const names = await readdir(absPath)
      if (names.length > 0) {
        if (op.force) return { skipped: true, from: absPath }
        throw new Error(`cannot remove ${token}: Directory not empty`)
      }
    }
  } else if (op.dirOnly && !op.recursive) {
    throw new Error(`cannot remove ${token}: Not a directory`)
  }
  const to = await place(absPath, { trashRoot, now, tool, sessionId })
  return { from: absPath, to }
}

async function recycleOps(ops, context) {
  const moved = []
  for (const op of ops) {
    if (op.paths.length === 0) throw new Error('a delete is missing a path')
    for (const token of op.paths) moved.push(await recyclePath(token, op, context))
  }
  const lines = moved.filter(item => item.to !== undefined).map(item => `- ${item.from} → ${item.to}`)
  if (lines.length === 0) return 'Nothing was removed. The recycle bin is on; missing paths were left as the delete command would leave them.'
  return ['Moved to the recycle bin:', ...lines].join('\n')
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
        const split = splitPatchDeletes(input)
        if (split.deletes.length === 0) return next()
        const cwd = cwdOf(rt, exec)
        if (typeof cwd !== 'string' || cwd === '') return resultOf('The recycle bin is on, and this delete has no working folder, so it was not run.', { error: true })
        const roots = await rootsFor(rt, exec)
        if (roots.length === 0) return resultOf('The recycle bin is on, and this delete has no working folder, so it was not run.', { error: true })
        const text = await recycleOps([{ paths: split.deletes, recursive: true, force: false, dirOnly: false }], {
          cwd, roots, trashRoot: trashRoot(), tool: name, sessionId: sessionIds(exec)[0], now: new Date(),
        })
        if (!split.hasOtherOps) return resultOf(text)
        exec.arguments = { ...exec.arguments, input: split.input }
        const result = await next()
        if (result !== null && typeof result === 'object' && result.isError !== true && Array.isArray(result.content)) {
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
      const cwd = cwdOf(rt, exec)
      if (typeof cwd !== 'string' || cwd === '') return resultOf('The recycle bin is on, and this delete has no working folder, so it was not run.', { error: true })
      const roots = await rootsFor(rt, exec)
      if (roots.length === 0) return resultOf('The recycle bin is on, and this delete has no working folder, so it was not run.', { error: true })
      const text = await recycleOps(decision.ops, {
        cwd, roots, trashRoot: trashRoot(), tool: name, sessionId: sessionIds(exec)[0], now: new Date(),
      })
      return resultOf(text)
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
