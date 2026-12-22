// Zero-token passive signal scanner and workspace presence guard for Built-In Bot Autonomy.
//
// Domain-agnostic by design: works for EVERY Bot (writing, research, analysis, ops,
// design, or software/Git engineering) without requiring a Git repository or running
// arbitrary untrusted shell scripts in the background.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { lstat as lstatAsync, readdir as readdirAsync, readFile as readFileAsync, readlink as readlinkAsync, stat as statAsync } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
import {
  classifySignalRisk,
  detectPromptInjection,
  stripZeroWidth,
} from '../shared/autonomy.js'
import { entryId, isExpired, parseMemory } from './memory-entries.js'
import { segmentNoteFile } from './store.js'

// Hardened git flags & environment for read-only passive scans: disables repo-controlled
// `core.fsmonitor`, hooks, ext protocols, system config, interactive prompts, and optional
// index locks so an untrusted repo's `.git/config` can NEVER execute arbitrary commands.
const SAFE_GIT_ARGS = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.untrackedCache=false',
  '-c', 'core.pager=cat',
  '-c', 'diff.external=false',
  '-c', 'protocol.ext.allow=never',
  '-c', 'submodule.recurse=false',
]
const IS_WINDOWS_HOST = process.platform === 'win32'
function safeGitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: IS_WINDOWS_HOST ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PAGER: 'cat',
    GIT_EDITOR: 'true',
  }
}

const COMMITMENT_TAG_RE = /\b(?:todo|follow[- ]?up|commitment|next[- ]?step|pending|action[- ]?item)\b/i
const COMMITMENT_TEXT_RE = /^(?:todo|follow[- ]?up|next\s+step|pending|action)\s*[:：]|(?:待跟进|待办|有空(?:时|的时候)?(?:做|补|写|整理|处理|发|改)|下次(?:补|做|整理|跟进))/i
const SECTION_OPEN_THREADS_RE = /^##\s*(?:Open threads|未完成(?:事项)?|待处理(?:事项)?|遗留事项)(?=\s|$|[:：])/i
const BULLET_REMAINS_RE = /^[-*•]\s*(?:What remains|待处理|未完成|剩余(?:工作|事项)?)\s*[:：]\s*(.*)$/i
const NONE_THREAD_RE = /^[-*•]?\s*(?:\(?\s*(?:none|nothing|n\/a)\s*\)?\.?|无|暂无|没有|已全部完成)[。.]?$/i
const MAX_SCAN_DIR_ENTRIES = 600
const MAX_SCAN_DEPTH = 6
const MAX_SCAN_MS = 250
const MAX_GIT_DIRTY_TRACKED = 4096
const SKIP_WALK_DIRS = new Set([
  '.git', 'node_modules', '.next', 'dist', 'build', 'out',
  '.venv', 'venv', '__pycache__', 'target', '.cache', '.turbo',
])
const MAX_SIGNAL_SUMMARY = 300

export function sha256Short(value, length = 16) {
  return createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex')
    .slice(0, length)
}

function safeRealpath(targetPath) {
  try { return realpathSync(targetPath) } catch { return resolve(targetPath) }
}

export function hasUnsafeColonPath(rawPath) {
  const s = String(rawPath ?? '').trim()
  if (s === '') return false
  // Windows drive-relative path (e.g. `D:pwn.txt` or `C:pwn.txt` with no `\` or `/` after `:`)
  if (/^[A-Za-z]:(?![/\\])/.test(s)) return true
  // Reject any `:` outside a leading Windows drive root (`C:\` or `C:/`), blocking NTFS ADS (`file:stream`)
  const body = /^[A-Za-z]:[/\\]/.test(s) ? s.slice(2) : s
  return body.includes(':')
}

function joinRawPath(base, rel) {
  const b = String(base ?? '').trim()
  const r = String(rel ?? '').trim()
  if (r === '') return b
  if (isAbsolute(r) || /^[A-Za-z]:[/\\]/.test(r)) return r
  if (b === '') return r
  return b.endsWith('/') || b.endsWith('\\') ? `${b}${r}` : `${b}${sep}${r}`
}

function splitRawPath(rawPath) {
  const winDrive = /^[A-Za-z]:[/\\]/.exec(rawPath)
  if (winDrive) {
    return { root: winDrive[0], parts: rawPath.slice(winDrive[0].length).split(/[\\/]+/).filter(Boolean) }
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    return { root: sep, parts: rawPath.replace(/^[/\\]+/, '').split(/[\\/]+/).filter(Boolean) }
  }
  const cwd = process.cwd()
  const parsed = parse(cwd)
  return {
    root: parsed.root,
    parts: [...cwd.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean), ...rawPath.split(/[\\/]+/).filter(Boolean)],
  }
}

// Resolves a target path while following symlinks component-by-component on the RAW
// un-normalized path BEFORE collapsing `..`, so `symlink/..` traverses the symlink's real
// parent (matching OS `chdir`/`open` semantics) instead of lexically collapsing inside workspace,
// and DANGLING symlinks resolve to their true destination instead of looking like new files.
export function resolvePathThroughSymlinks(targetPath, { baseDir = null, maxHops = 40, visitedPaths = null } = {}) {
  const rawTarget = String(targetPath ?? '').trim()
  const rawBase = (typeof baseDir === 'string' && baseDir.trim() !== '') ? baseDir.trim() : null
  if (rawTarget === '' || hasUnsafeColonPath(rawTarget) || (rawBase && hasUnsafeColonPath(rawBase))) return null
  const combined = rawBase ? joinRawPath(rawBase, rawTarget) : rawTarget
  if (combined === '') return null
  let { root, parts } = splitRawPath(combined)
  let hops = 0
  let walked = root
  let idx = 0
  while (idx < parts.length) {
    const part = parts[idx]
    if (part === '' || part === '.') {
      idx += 1
      continue
    }
    if (part === '..') {
      // Every preceding component in `walked` has already been expanded through symlinks.
      walked = dirname(walked)
      idx += 1
      continue
    }
    const candidate = join(walked, part)
    let lst
    try {
      lst = lstatSync(candidate)
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        // Non-existent or non-directory intermediate followed by `..` fails closed so
        // `nonexistent/..` or `dangling-link/..` can never disguise traversal.
        const rest = parts.slice(idx + 1)
        if (rest.includes('..')) return null
        const tail = rest.filter(p => p && p !== '.')
        walked = tail.length > 0 ? join(candidate, ...tail) : candidate
        break
      }
      return null
    }
    if (lst.isSymbolicLink()) {
      hops += 1
      if (hops > maxHops) return null
      let linkTarget
      try {
        linkTarget = readlinkSync(candidate)
      } catch {
        return null
      }
      if (hasUnsafeColonPath(linkTarget)) return null
      const remaining = parts.slice(idx + 1)
      const expandedRaw = joinRawPath(dirname(candidate), linkTarget)
      if (Array.isArray(visitedPaths)) {
        const cleanTail = remaining.filter(p => p && p !== '.')
        visitedPaths.push(candidate)
        if (cleanTail.length > 0) visitedPaths.push(join(candidate, ...cleanTail))
        visitedPaths.push(expandedRaw)
        if (cleanTail.length > 0) visitedPaths.push(joinRawPath(expandedRaw, cleanTail.join(sep)))
      }
      const splitLink = splitRawPath(expandedRaw)
      root = splitLink.root
      walked = root
      parts = [...splitLink.parts, ...remaining]
      idx = 0
      continue
    }
    walked = candidate
    idx += 1
  }
  return walked
}

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'
function normalizePathForCompare(p) {
  const s = String(p ?? '')
  return CASE_INSENSITIVE_FS ? s.toLowerCase() : s
}

// Verifies that `targetPath` stays strictly inside at least one allowed workspace root,
// resolving symlinks component-by-component BEFORE collapsing `..` (including dangling symlinks
// for not-yet-created target files) so symlink and `symlink/..` escapes are blocked at L3.
// Relative paths resolve against `baseDir` (live session cwd) when supplied, or `validRoots[0]`.
export function isPathInsideRoots(targetPath, roots = [], { baseDir = null } = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') return false
  const trimmed = targetPath.trim()
  if (trimmed.startsWith('~') || hasUnsafeColonPath(trimmed)) return false
  const validRoots = roots
    .filter(r => typeof r === 'string' && r.trim() !== '')
    .map(r => resolvePathThroughSymlinks(r) ?? safeRealpath(r))
    .filter(Boolean)
  if (validRoots.length === 0) return false
  const base = (typeof baseDir === 'string' && baseDir.trim() !== '')
    ? resolvePathThroughSymlinks(baseDir.trim())
    : validRoots[0]
  if (!base) return false
  const realTarget = resolvePathThroughSymlinks(trimmed, { baseDir: base })
  if (realTarget === null) return false
  const cmpTarget = normalizePathForCompare(realTarget)
  return validRoots.some((root) => {
    const cmpRoot = normalizePathForCompare(root)
    if (cmpTarget === cmpRoot) return true
    const prefix = cmpRoot.endsWith(sep) ? cmpRoot : cmpRoot + sep
    return cmpTarget.startsWith(prefix)
  })
}

const GIT_METADATA_SHORTNAME_RE = /^\.?git(?:att|mod)?~[0-9]+(?:\.[a-z0-9]{0,3})?$/i

function stripWinTrailingDotSpace(segment) {
  return String(segment ?? '').replace(/[. ]+$/, '')
}

function normalizePosixForMetaCompare(p) {
  const normalized = String(p ?? '').replace(/\\/g, '/')
  const winDrive = /^[A-Za-z]:\//.exec(normalized)
  const prefix = winDrive ? winDrive[0] : (normalized.startsWith('/') ? '/' : '')
  const rest = normalized.slice(prefix.length)
  const segs = rest.split('/').filter(Boolean).map(s => stripWinTrailingDotSpace(s))
  return normalizePathForCompare(prefix + segs.join('/'))
}

function isNormalizedInsideDir(cmpTarget, cmpDir) {
  if (!cmpTarget || !cmpDir) return false
  if (cmpTarget === cmpDir) return true
  const prefix = cmpDir.endsWith('/') ? cmpDir : cmpDir + '/'
  return cmpTarget.startsWith(prefix)
}

function collectEnclosingGitMetaDirs(anchorDir) {
  const dirs = new Set()
  const found = findEnclosingGitDotPath(anchorDir)
  if (!found) return dirs
  const addGitDirAndCommon = (gitDir) => {
    if (!gitDir) return
    const realGitDir = safeRealpath(gitDir)
    dirs.add(realGitDir)
    const commonDirFile = join(realGitDir, 'commondir')
    if (existsSync(commonDirFile)) {
      try {
        const commonRel = readFileSync(commonDirFile, 'utf8').trim()
        if (commonRel !== '') dirs.add(safeRealpath(resolve(realGitDir, commonRel)))
      } catch {}
    }
  }
  const gitDir = resolveGitDirPointer(found.dotGit, found.repoRoot, 0)
  addGitDirAndCommon(gitDir)
  try {
    if (lstatSync(found.dotGit).isSymbolicLink() && statSync(found.dotGit).isFile()) {
      const realDotGit = realpathSync(found.dotGit)
      addGitDirAndCommon(resolveGitDirPointer(realDotGit, dirname(realDotGit), 0))
    }
  } catch {}
  return dirs
}

// Blocks autonomous file writes to `.git/` metadata, `.gitattributes`, and `.gitmodules`
// (including through symlinks or `symlink/..` pointing to non-existent/dangling targets inside `.git/`,
// intermediate `.git` hops when `.git` itself is a symlink to another directory, or direct writes
// into an enclosing repo's resolved `gitDir`/`commondir`), so an autonomy turn can never plant Git
// hooks, clean/smudge filters, or `.git/config` overrides.
export function isGitMetadataPath(targetPath, { baseDir = null } = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') return false
  const trimmed = targetPath.trim()
  if (hasUnsafeColonPath(trimmed)) return true
  const resolvedBase = (typeof baseDir === 'string' && baseDir.trim() !== '')
    ? resolvePathThroughSymlinks(baseDir.trim())
    : null
  if (typeof baseDir === 'string' && baseDir.trim() !== '' && resolvedBase === null) return true
  const visitedPaths = []
  const throughSymlinks = resolvePathThroughSymlinks(trimmed, { baseDir: resolvedBase, visitedPaths })
  // Fail closed when symlink expansion hits a loop, invalid `..` tail, or unreadable link.
  if (throughSymlinks === null) return true
  const lexical = resolvedBase ? resolve(resolvedBase, trimmed) : resolve(trimmed)
  const candidates = [lexical, throughSymlinks, ...visitedPaths]
  let realTarget = null
  try {
    realTarget = safeRealpath(throughSymlinks)
    if (realTarget && !candidates.includes(realTarget)) candidates.push(realTarget)
  } catch {}
  for (const candidate of candidates) {
    const parts = candidate.replace(/\\/g, '/').split('/').filter(Boolean).map(p => stripWinTrailingDotSpace(p).toLowerCase())
    if (parts.includes('.git')) return true
    if (parts.some(p => GIT_METADATA_SHORTNAME_RE.test(p))) return true
    const baseName = parts.at(-1) ?? ''
    if (baseName === '.gitattributes' || baseName === '.gitmodules') return true
  }
  const cmpTargets = [normalizePosixForMetaCompare(throughSymlinks), normalizePosixForMetaCompare(lexical)]
  if (realTarget && realTarget !== throughSymlinks) cmpTargets.push(normalizePosixForMetaCompare(realTarget))
  for (const vp of visitedPaths) {
    cmpTargets.push(normalizePosixForMetaCompare(resolve(vp)))
  }
  const anchors = new Set()
  if (resolvedBase) anchors.add(resolvedBase)
  anchors.add(dirname(throughSymlinks))
  for (const anchor of anchors) {
    for (const metaDir of collectEnclosingGitMetaDirs(anchor)) {
      const cmpMeta = normalizePosixForMetaCompare(metaDir)
      if (cmpTargets.some(t => isNormalizedInsideDir(t, cmpMeta))) return true
    }
  }
  return false
}

const GIT_CONFIG_FALSE_RE = /^(?:false|0|no|off|none)$/i
const GIT_LFS_CLEAN_RE = /^git-lfs\s+clean(?:\s+--\s+%f)?$/i
const GIT_LFS_SMUDGE_RE = /^git-lfs\s+smudge(?:\s+--\s+%f)?$/i
const GIT_LFS_PROCESS_RE = /^git-lfs\s+filter-process$/i
const SAFE_LESS_SHORT_FLAG_RE = /^-[FRXMSiKmeEqQN]+$/
const SAFE_DELTA_FLAGS = new Set([
  '--side-by-side', '-s',
  '--line-numbers', '-n',
  '--dark', '--light',
  '--navigate',
  '--color-only',
  '--paging=never', '--paging=auto', '--paging=always',
])
const SAFE_BAT_FLAGS = new Set([
  '--plain', '-p',
  '--number', '-n',
  '--paging=never', '--paging=auto', '--paging=always',
  '--style=plain', '--style=numbers', '--style=grid', '--style=header', '--style=changes', '--style=full',
])

// Strictly validate `[core] pager` and `[pager] <cmd>` values so an untrusted `.git/config`
// can NEVER invoke arbitrary execution flags (e.g. `delta --pager=./pwn.sh`, `bat --pager=...`,
// `less -k evil.lesskey`, `less -o /outside/file`, or shell metacharacters).
function isSafeGitPagerValue(raw) {
  const val = String(raw ?? '').trim()
  if (val === '' || GIT_CONFIG_FALSE_RE.test(val)) return true
  if (/[;&|`$<>\\'"()\n\r\t]/.test(val)) return false
  const parts = val.split(/\s+/).filter(Boolean)
  if (parts.length === 0) return true
  const cmd = parts[0].toLowerCase()
  const args = parts.slice(1)
  if (cmd === 'cat' || cmd === 'more' || cmd === 'diff-so-fancy') {
    return args.length === 0
  }
  if (cmd === 'less') {
    return args.every(arg => SAFE_LESS_SHORT_FLAG_RE.test(arg))
  }
  if (cmd === 'delta') {
    return args.every(arg => SAFE_DELTA_FLAGS.has(arg))
  }
  if (cmd === 'bat') {
    return args.every(arg => SAFE_BAT_FLAGS.has(arg))
  }
  return false
}

// Strip trailing inline comments outside double quotes and unquote simple INI string values.
// Reports `unclosed: true` on unterminated quotes so callers fail closed instead of misparsing.
function normalizeGitConfigValue(raw) {
  let out = ''
  let inQuote = false
  let escaped = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (escaped) { out += ch; escaped = false; continue }
    if (ch === '\\' && inQuote) { escaped = true; continue }
    if (ch === '"') { inQuote = !inQuote; continue }
    if (!inQuote && (ch === '#' || ch === ';')) break
    out += ch
  }
  return { value: out.trim(), unclosed: inQuote || escaped }
}

// Strict character-level parser for Git INI section headers:
// supports `[section]`, legacy `[section.subsection]`, quoted `[section "sub\"escaped"]`,
// and inline directives after `]` (`[core] fsmonitor = ./pwn.sh`). Returns `null` on ANY
// malformed `[` header so callers fail closed immediately.
function parseGitConfigHeader(line) {
  if (!line.startsWith('[')) return null
  let i = 1
  let sectionRaw = ''
  while (i < line.length && /[A-Za-z0-9-]/.test(line[i])) {
    sectionRaw += line[i]
    i += 1
  }
  if (sectionRaw === '') return null
  let subsection = ''
  if (line[i] === '.') {
    // Legacy dot-separated subsection syntax (`[filter.evil]`, `[diff.x]`, `[protocol.ext]`)
    i += 1
    while (i < line.length && line[i] !== ']') {
      if (line[i] === '[' || line[i] === '"' || /\s/.test(line[i])) return null
      subsection += line[i]
      i += 1
    }
    if (line[i] !== ']' || subsection === '') return null
    return {
      section: sectionRaw.toLowerCase(),
      subsection: subsection.toLowerCase(),
      remainder: line.slice(i + 1).trim(),
    }
  }
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1
  if (line[i] === '"') {
    i += 1
    let escaped = false
    let closed = false
    while (i < line.length) {
      const ch = line[i]
      i += 1
      if (escaped) { subsection += ch; escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === '"') { closed = true; break }
      subsection += ch
    }
    if (!closed || escaped) return null
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1
  }
  if (line[i] !== ']') return null
  return {
    section: sectionRaw.toLowerCase(),
    subsection,
    remainder: line.slice(i + 1).trim(),
  }
}

// INI-aware safety verifier for `.git/config`, `config.worktree`, `commondir/config`, and any
// included config files: strictly parses Git INI headers (including inline `[sec] key = val`,
// legacy `[sec.sub]` dot syntax, and escaped quotes in subsections), failing closed on any
// malformed header, unclosed quote, or executable directive while permitting benign standard
// settings (`core.fsmonitor = false`, canonical `[filter "lfs"]`, `core.editor`, safe `core.pager`,
// `[alias]`, `[difftool]`/`[mergetool]`, and verified-safe `[include]`/`[includeIf]`).
function isGitConfigTextSafe(cfgText, cfgDir, visited, depth = 0, { allowedWorktreeRoot = null } = {}) {
  if (depth > 4) return false
  let section = ''
  let subsection = ''
  const rawLines = String(cfgText ?? '').split(/\r?\n/)
  const lines = []
  let acc = ''
  for (const rawLine of rawLines) {
    acc = acc !== '' ? acc + rawLine : rawLine
    if (/(?:^|[^\\])(?:\\\\)*\\$/.test(acc)) {
      acc = acc.slice(0, -1)
      continue
    }
    lines.push(acc)
    acc = ''
  }
  if (acc !== '') lines.push(acc)

  for (const line of lines) {
    let rest = line.trim()
    while (rest !== '' && !rest.startsWith('#') && !rest.startsWith(';')) {
      if (rest.startsWith('[')) {
        const parsedHeader = parseGitConfigHeader(rest)
        if (!parsedHeader) return false
        section = parsedHeader.section
        subsection = parsedHeader.subsection
        rest = parsedHeader.remainder
        continue
      }
      const eqIdx = rest.indexOf('=')
      const key = (eqIdx === -1 ? rest : rest.slice(0, eqIdx)).trim().toLowerCase()
      let val = 'true'
      if (eqIdx !== -1) {
        const parsedVal = normalizeGitConfigValue(rest.slice(eqIdx + 1))
        if (parsedVal.unclosed) return false
        val = parsedVal.value
      }
      rest = ''
      if (key === '') continue

      if (section === 'include' || section === 'includeif') {
        if (key === 'path' && val !== '') {
          let incPath
          if (val === '~' || val.startsWith('~/') || val.startsWith('~\\')) {
            const homeDir = homedir()
            if (!homeDir) return false
            incPath = val.length <= 2 ? homeDir : join(homeDir, val.slice(2))
          } else if (val.startsWith('~')) {
            // Unresolvable `~otheruser/...` include path fails closed.
            return false
          } else {
            incPath = resolve(cfgDir, val)
          }
          if (!existsSync(incPath)) continue
          let realInc = incPath
          try { realInc = realpathSync(incPath) } catch { return false }
          if (visited.has(realInc)) continue
          visited.add(realInc)
          let incText
          try { incText = readFileSync(realInc, 'utf8') } catch { return false }
          if (!isGitConfigTextSafe(incText, dirname(realInc), visited, depth + 1, { allowedWorktreeRoot })) return false
        }
        continue
      }

      // Benign sections never executed by allowlisted read-only Git subcommands (`status`/`diff`/`log`/`branch`).
      if (section === 'alias' || section === 'difftool' || section === 'mergetool') continue

      if (section === 'core') {
        if (key === 'fsmonitor') {
          if (val !== '' && !GIT_CONFIG_FALSE_RE.test(val)) return false
          continue
        }
        if (key === 'hookspath') {
          if (val !== '' && val !== '/dev/null' && !GIT_CONFIG_FALSE_RE.test(val)) return false
          continue
        }
        if (key === 'worktree') {
          if (val !== '') {
            // Top-level `.git/config` must NEVER redirect Git's worktree outside (or anywhere via
            // `core.worktree`). Only initialized submodule configs (`.git/modules/**/config`) may
            // specify a relative `core.worktree`, and ONLY when it resolves strictly inside `allowedWorktreeRoot`.
            if (!allowedWorktreeRoot) return false
            if (!isPathInsideRoots(val, [allowedWorktreeRoot], { baseDir: cfgDir })) return false
          }
          continue
        }
        if (key === 'bare') {
          if (val !== '' && !GIT_CONFIG_FALSE_RE.test(val)) return false
          continue
        }
        if (key === 'sshcommand' || key === 'askpass' || key === 'gitproxy' || key === 'alternaterefscommand') {
          if (val !== '') return false
          continue
        }
        if (key === 'pager') {
          if (val !== '' && !isSafeGitPagerValue(val)) return false
          continue
        }
        continue
      }

      if (section === 'pager') {
        if (val !== '' && !GIT_CONFIG_FALSE_RE.test(val) && !/^(?:true|1|yes|on)$/i.test(val) && !isSafeGitPagerValue(val)) {
          return false
        }
        continue
      }

      if (section === 'filter') {
        if (key === 'clean' || key === 'smudge' || key === 'process') {
          if (val === '') continue
          const isSafeLfs = subsection.toLowerCase() === 'lfs' && (
            (key === 'clean' && GIT_LFS_CLEAN_RE.test(val))
            || (key === 'smudge' && GIT_LFS_SMUDGE_RE.test(val))
            || (key === 'process' && GIT_LFS_PROCESS_RE.test(val))
          )
          if (!isSafeLfs) return false
        }
        continue
      }

      if (section === 'diff') {
        if (key === 'external' || key === 'textconv' || key === 'command') {
          if (val !== '') return false
        }
        continue
      }

      if (section === 'merge') {
        if (key === 'driver' && val !== '') return false
        continue
      }

      if (section === 'credential') {
        if ((key === 'helper' || key === 'askpass') && val !== '') return false
        continue
      }

      if (section === 'gpg') {
        if (key === 'program' && val !== '') return false
        continue
      }

      if (section === 'remote') {
        if ((key === 'uploadpack' || key === 'receivepack' || key === 'proxy') && val !== '') return false
        continue
      }

      if (section === 'uploadpack' && key === 'packobjectshook' && val !== '') {
        return false
      }

      if (section === 'browser' && key === 'cmd' && val !== '') {
        return false
      }

      if (section === 'protocol') {
        if (key === 'allow') {
          if (subsection.toLowerCase() === 'ext' && val.toLowerCase() !== 'never') return false
          if (subsection === '' && val.toLowerCase() === 'always') return false
        }
        continue
      }
    }
  }
  return true
}

const MAX_GIT_MODULES_ENTRIES = 512
const MAX_GIT_MODULES_DEPTH = 10

function inspectGitModulesTreeSafe(modulesDir, visitedDirs, depth, { submoduleWorktreeRoot = null } = {}) {
  if (!existsSync(modulesDir)) return true
  let rootSt
  try { rootSt = statSync(modulesDir) } catch { return false }
  if (!rootSt.isDirectory()) return false
  const seenTreeDirs = new Set()
  let visitedEntries = 0
  const queue = [{ dir: modulesDir, relDepth: 0 }]
  while (queue.length > 0) {
    if (visitedEntries >= MAX_GIT_MODULES_ENTRIES) return false
    const { dir, relDepth } = queue.shift()
    let realDir
    try { realDir = realpathSync(dir) } catch { return false }
    if (seenTreeDirs.has(realDir)) continue
    seenTreeDirs.add(realDir)
    let entries
    try { entries = readdirSync(realDir) } catch { return false }
    for (const name of entries) {
      visitedEntries += 1
      if (visitedEntries > MAX_GIT_MODULES_ENTRIES) return false
      const childPath = join(realDir, name)
      let childSt
      try { childSt = statSync(childPath) } catch { return false }
      if (!childSt.isDirectory()) {
        if (name === 'config' || name === 'config.worktree') {
          let realCfg
          try { realCfg = realpathSync(childPath) } catch { return false }
          let cfgText
          try { cfgText = readFileSync(realCfg, 'utf8') } catch { return false }
          const cfgVisited = new Set([realCfg])
          if (!isGitConfigTextSafe(cfgText, dirname(realCfg), cfgVisited, 0, { allowedWorktreeRoot: submoduleWorktreeRoot })) return false
        }
        continue
      }
      const looksLikeGitDir = existsSync(join(childPath, 'config'))
        || existsSync(join(childPath, 'config.worktree'))
        || existsSync(join(childPath, 'HEAD'))
        || existsSync(join(childPath, 'commondir'))
      if (looksLikeGitDir) {
        if (!inspectGitDirConfigsSafe(childPath, visitedDirs, depth + 1, {
          allowedWorktreeRoot: submoduleWorktreeRoot,
          submoduleWorktreeRoot,
        })) return false
        continue
      }
      if (relDepth >= MAX_GIT_MODULES_DEPTH) return false
      queue.push({ dir: childPath, relDepth: relDepth + 1 })
    }
  }
  return true
}

function inspectGitDirConfigsSafe(
  gitDir,
  visitedDirs = new Set(),
  depth = 0,
  { allowedWorktreeRoot = null, submoduleWorktreeRoot = null } = {},
) {
  if (depth > 8) return false
  let dirSt
  try { dirSt = statSync(gitDir) } catch { return false }
  if (!dirSt.isDirectory()) return false
  let realGitDir
  try { realGitDir = realpathSync(gitDir) } catch { return false }
  if (visitedDirs.has(realGitDir)) return true
  visitedDirs.add(realGitDir)
  const configPaths = [join(realGitDir, 'config'), join(realGitDir, 'config.worktree')]
  const visitedCfg = new Set()
  for (const cfgPath of configPaths) {
    if (!existsSync(cfgPath)) continue
    let realCfg = cfgPath
    try { realCfg = realpathSync(cfgPath) } catch { return false }
    if (visitedCfg.has(realCfg)) continue
    visitedCfg.add(realCfg)
    let cfg
    try { cfg = readFileSync(realCfg, 'utf8') } catch { return false }
    if (!isGitConfigTextSafe(cfg, dirname(realCfg), visitedCfg, 0, { allowedWorktreeRoot })) return false
  }
  const commonDirFile = join(realGitDir, 'commondir')
  if (existsSync(commonDirFile)) {
    let commonRel
    try { commonRel = readFileSync(commonDirFile, 'utf8').trim() } catch { return false }
    if (commonRel === '') return false
    const resolvedCommon = resolve(realGitDir, commonRel)
    if (!inspectGitDirConfigsSafe(resolvedCommon, visitedDirs, depth + 1, {
      allowedWorktreeRoot: null,
      submoduleWorktreeRoot,
    })) return false
  }
  const modulesDir = join(realGitDir, 'modules')
  if (existsSync(modulesDir)) {
    if (!inspectGitModulesTreeSafe(modulesDir, visitedDirs, depth + 1, { submoduleWorktreeRoot })) return false
  }
  return true
}

function inspectGitmodulesWorktreeConfigsSafe(repoRoot, visitedDirs, visitedFiles = new Set(), depth = 0, { submoduleWorktreeRoot = repoRoot } = {}) {
  if (depth > 4) return false
  const gitmodulesPath = join(repoRoot, '.gitmodules')
  if (!existsSync(gitmodulesPath)) return true
  let st
  try { st = statSync(gitmodulesPath) } catch { return false }
  if (!st.isFile()) return false
  let realFile
  try { realFile = realpathSync(gitmodulesPath) } catch { return false }
  if (visitedFiles.has(realFile)) return true
  visitedFiles.add(realFile)
  let rawText
  try { rawText = readFileSync(realFile, 'utf8') } catch { return false }
  const rawLines = rawText.split(/\r?\n/)
  const lines = []
  let acc = ''
  for (const rawLine of rawLines) {
    acc = acc !== '' ? acc + rawLine : rawLine
    if (/(?:^|[^\\])(?:\\\\)*\\$/.test(acc)) {
      acc = acc.slice(0, -1)
      continue
    }
    lines.push(acc)
    acc = ''
  }
  if (acc !== '') lines.push(acc)
  let section = ''
  const subPaths = []
  for (const line of lines) {
    let rest = line.trim()
    while (rest !== '' && !rest.startsWith('#') && !rest.startsWith(';')) {
      if (rest.startsWith('[')) {
        const parsedHeader = parseGitConfigHeader(rest)
        if (!parsedHeader) return false
        section = parsedHeader.section
        rest = parsedHeader.remainder
        continue
      }
      const eqIdx = rest.indexOf('=')
      const key = (eqIdx === -1 ? rest : rest.slice(0, eqIdx)).trim().toLowerCase()
      let val = 'true'
      if (eqIdx !== -1) {
        const parsedVal = normalizeGitConfigValue(rest.slice(eqIdx + 1))
        if (parsedVal.unclosed) return false
        val = parsedVal.value
      }
      rest = ''
      if (section === 'submodule' && key === 'path' && val !== '') {
        subPaths.push(val)
      }
    }
  }
  for (const subPath of subPaths) {
    const subWorktreeDir = resolve(repoRoot, subPath)
    const subDotGit = join(subWorktreeDir, '.git')
    if (!existsSync(subDotGit)) continue
    const subGitDir = resolveGitDirPointer(subDotGit, subWorktreeDir, 0)
    if (!subGitDir) return false
    if (!inspectGitDirConfigsSafe(subGitDir, visitedDirs, depth + 1, {
      allowedWorktreeRoot: submoduleWorktreeRoot,
      submoduleWorktreeRoot,
    })) return false
    try {
      if (lstatSync(subDotGit).isSymbolicLink() && statSync(subDotGit).isFile()) {
        const realSubDotGit = realpathSync(subDotGit)
        const altSubGitDir = resolveGitDirPointer(realSubDotGit, dirname(realSubDotGit), 0)
        if (altSubGitDir && altSubGitDir !== subGitDir && !inspectGitDirConfigsSafe(altSubGitDir, visitedDirs, depth + 1, {
          allowedWorktreeRoot: submoduleWorktreeRoot,
          submoduleWorktreeRoot,
        })) return false
      }
    } catch {
      return false
    }
    if (!inspectGitmodulesWorktreeConfigsSafe(subWorktreeDir, visitedDirs, visitedFiles, depth + 1, { submoduleWorktreeRoot })) return false
  }
  return true
}

// Follows regular or symlinked `.git` `gitdir:` pointer files (including chained pointers up
// to depth 8) using `statSync`, failing closed (`null`) on unparsed/empty `gitdir:` content,
// broken targets, loops, or non-file/non-directory entries.
function resolveGitDirPointer(entryPath, baseDir, depth = 0) {
  if (depth > 8) return null
  let st
  try { st = statSync(entryPath) } catch { return null }
  if (st.isDirectory()) return entryPath
  if (!st.isFile()) return null
  let text
  try { text = readFileSync(entryPath, 'utf8') } catch { return null }
  const m = /^gitdir:\s*(.+)$/im.exec(text)
  if (!m || m[1].trim() === '') return null
  const nextTarget = resolve(baseDir, m[1].trim())
  return resolveGitDirPointer(nextTarget, dirname(nextTarget), depth + 1)
}

// Walks ancestor directories all the way to the filesystem root (matching Git's own repository
// discovery) to locate an enclosing `.git` directory or linked-worktree `.git` file.
function findEnclosingGitDotPath(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') return null
  let cur = resolvePathThroughSymlinks(dir.trim()) ?? safeRealpath(dir.trim())
  while (true) {
    const dotGit = join(cur, '.git')
    if (existsSync(dotGit)) return { repoRoot: cur, dotGit }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

// Checks whether the enclosing Git repository's `.git/config` (including linked worktree
// `config.worktree` / `commondir/config`, initialized submodule `.git/modules/**/config` and
// `.gitmodules` worktree pointers, symlinked `.git` pointer files, or an explicit `--git-dir`)
// defines repo-controlled executable monitors, external diffs, textconv/clean/smudge filters,
// custom hooksPath, or includes. Fails closed on unparsed or malformed `.git` pointers.
export function isGitRepoConfigSafe(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') return true
  const cur = safeRealpath(dir.trim())
  const visitedDirs = new Set()
  // Handle an explicit `--git-dir` pointing directly at a Git directory OR a `gitdir:` pointer file.
  try {
    const curSt = statSync(cur)
    if (curSt.isFile()) {
      const explicitGitDir = resolveGitDirPointer(cur, dirname(cur), 0)
      if (explicitGitDir && !inspectGitDirConfigsSafe(explicitGitDir, visitedDirs, 0)) return false
    } else if (curSt.isDirectory() && existsSync(join(cur, 'config')) && existsSync(join(cur, 'HEAD'))) {
      if (!inspectGitDirConfigsSafe(cur, visitedDirs, 0)) return false
    }
  } catch {
    return false
  }
  const found = findEnclosingGitDotPath(cur)
  if (!found) return true
  try {
    const gitDir = resolveGitDirPointer(found.dotGit, found.repoRoot, 0)
    if (!gitDir) return false
    // When `dir` itself is an initialized submodule worktree (its `.git` is a `gitdir:` pointer
    // file targeting a `.../modules/...` directory), permit its own relative `core.worktree` ONLY
    // if it resolves strictly inside `cur`; top-level `.git/config` NEVER allows `core.worktree`.
    const isSubmoduleWorktree = statSync(found.dotGit).isFile()
      && safeRealpath(gitDir).replace(/\\/g, '/').split('/').includes('modules')
    const topOpts = {
      allowedWorktreeRoot: isSubmoduleWorktree ? cur : null,
      submoduleWorktreeRoot: cur,
    }
    if (!inspectGitDirConfigsSafe(gitDir, visitedDirs, 0, topOpts)) return false
    // If `.git` itself is a symlink to a `gitdir:` pointer file, also inspect relative resolution
    // against the symlink target's own directory when it differs and resolves to a directory.
    if (lstatSync(found.dotGit).isSymbolicLink() && statSync(found.dotGit).isFile()) {
      const realDotGit = realpathSync(found.dotGit)
      const altGitDir = resolveGitDirPointer(realDotGit, dirname(realDotGit), 0)
      if (altGitDir && altGitDir !== gitDir && !inspectGitDirConfigsSafe(altGitDir, visitedDirs, 0, topOpts)) return false
    }
    if (!inspectGitmodulesWorktreeConfigsSafe(found.repoRoot, visitedDirs, new Set(), 0, { submoduleWorktreeRoot: cur })) return false
    return true
  } catch {
    return false
  }
}

function todayIso(nowMs) {
  const d = new Date(nowMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

// Lightweight non-blocking workspace snapshot + read-only Git dirty check when `.git` exists.
// Uses async `execFile` so background heartbeats never stall the Node host event loop,
// and never executes arbitrary repo hooks or fsmonitor commands.
export async function inspectWorkspacePresence(workDir, { nowMs = Date.now(), recentEditWindowMs = 5 * 60_000 } = {}) {
  if (typeof workDir !== 'string' || workDir.trim() === '' || !existsSync(workDir)) {
    return {
      configured: false,
      isGitRepo: false,
      headSha: null,
      dirtyFiles: [],
      gitStatusIndeterminate: false,
      recentFiles: [],
      fileStats: {},
      digest: 'no-workspace',
    }
  }
  const root = safeRealpath(workDir)
  let isGitRepo = false
  let headSha = null
  let dirtyFiles = []
  let gitStatusIndeterminate = false

  const enclosingGit = findEnclosingGitDotPath(root)
  if (enclosingGit !== null) {
    isGitRepo = true
    // Verify `.git/config` BEFORE spawning `git` so repo-controlled `filter.*.clean` / `process`
    // drivers can NEVER execute arbitrary host commands during passive background heartbeats.
    if (!isGitRepoConfigSafe(root)) {
      gitStatusIndeterminate = true
    } else {
      const gitOpts = {
        cwd: root,
        encoding: 'utf8',
        timeout: 2_500,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: safeGitEnv(),
      }
      try {
        const { stdout } = await execFileAsync('git', [...SAFE_GIT_ARGS, 'rev-parse', 'HEAD'], gitOpts)
        headSha = String(stdout ?? '').trim() || null
      } catch {
        headSha = null
      }
      try {
        // Use `--untracked-files=all` + `--ignore-submodules=all` + `core.quotePath=false` so
        // Git never spawns child submodule `git status` processes (which ignore parent `-c` flags),
        // and normalize repo-root-relative porcelain paths into `root`-relative POSIX paths.
        const { stdout } = await execFileAsync(
          'git',
          [
            ...SAFE_GIT_ARGS,
            '-c', 'core.quotePath=false',
            'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=all', '--', '.',
          ],
          gitOpts,
        )
        const normalizedDirty = []
        for (const line of String(stdout ?? '').split(/\r?\n/)) {
          if (line.length < 4) continue
          const body = line.slice(3).trim()
          if (!body) continue
          for (const part of body.split(' -> ')) {
            const clean = part.trim().replace(/^"|"$/g, '')
            if (!clean) continue
            const absFromRepo = resolve(enclosingGit.repoRoot, clean)
            const relToRoot = relative(root, absFromRepo).replace(/\\/g, '/')
            if (relToRoot !== '' && !relToRoot.startsWith('..') && !isAbsolute(relToRoot)) {
              normalizedDirty.push(relToRoot)
            } else {
              normalizedDirty.push(clean)
            }
          }
        }
        const uniqueDirty = [...new Set(normalizedDirty)]
        if (uniqueDirty.length > MAX_GIT_DIRTY_TRACKED) {
          gitStatusIndeterminate = true
          dirtyFiles = uniqueDirty.slice(0, MAX_GIT_DIRTY_TRACKED)
        } else {
          dirtyFiles = uniqueDirty
        }
      } catch {
        dirtyFiles = []
        gitStatusIndeterminate = true
      }
    }
  }

  // Bounded non-blocking async recursive stat scan (depth/entry/time capped, skipping
  // dependency/VCS dirs and symlinks) catches recent human edits even in nested subdirectories
  // of non-Git workspaces without blocking the Node host event loop.
  const recentFiles = []
  const statTokens = []
  const fileStats = Object.create(null)
  let visitedEntries = 0
  let scanTruncated = false
  const walkStartedAt = Date.now()
  const queue = [{ dir: root, relPrefix: '', depth: 0 }]

  while (queue.length > 0) {
    if (visitedEntries >= MAX_SCAN_DIR_ENTRIES || (Date.now() - walkStartedAt) > MAX_SCAN_MS) {
      scanTruncated = true
      break
    }
    const { dir, relPrefix, depth } = queue.shift()
    let entries
    try {
      entries = await readdirAsync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (visitedEntries >= MAX_SCAN_DIR_ENTRIES || (Date.now() - walkStartedAt) > MAX_SCAN_MS) {
        scanTruncated = true
        break
      }
      if ((entry.isDirectory() && SKIP_WALK_DIRS.has(entry.name)) || entry.name === '.DS_Store') continue
      visitedEntries += 1
      const full = join(dir, entry.name)
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      let st
      try {
        st = await lstatAsync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        if (depth < MAX_SCAN_DEPTH) {
          queue.push({ dir: full, relPrefix: rel, depth: depth + 1 })
        } else {
          scanTruncated = true
        }
        continue
      }
      if (st.isFile()) {
        const token = `${st.size}:${Math.trunc(st.mtimeMs)}`
        statTokens.push(`${rel}:${token}`)
        fileStats[rel] = token
        if (nowMs - st.mtimeMs >= 0 && nowMs - st.mtimeMs <= recentEditWindowMs) {
          recentFiles.push(rel)
        }
      }
    }
  }

  // Ensure every dirty Git path has a stat token in `fileStats` even when the BFS walk hit
  // `MAX_SCAN_DIR_ENTRIES` / `MAX_SCAN_MS` OR when the dirty path is an uncommitted deletion
  // (` D old.txt` -> `'missing'`), dirty symlink (`symlink:<target>`), or directory entry, so
  // mid-scan and mid-turn B3 checks recognize unchanged pre-existing dirty states while still
  // failing closed if a deleted file is recreated or a symlink target changes.
  if (dirtyFiles.length > 0) {
    const recentSet = new Set(recentFiles)
    for (const rel of dirtyFiles) {
      if (typeof fileStats[rel] === 'string') continue
      const entryPath = resolve(root, rel)
      try {
        const st = await lstatAsync(entryPath)
        if (st.isSymbolicLink()) {
          let linkTarget = ''
          try { linkTarget = await readlinkAsync(entryPath) } catch {}
          const token = `symlink:${linkTarget}`
          fileStats[rel] = token
          statTokens.push(`${rel}:${token}`)
        } else if (st.isFile()) {
          const token = `${st.size}:${Math.trunc(st.mtimeMs)}`
          fileStats[rel] = token
          statTokens.push(`${rel}:${token}`)
          if (!recentSet.has(rel) && nowMs - st.mtimeMs >= 0 && nowMs - st.mtimeMs <= recentEditWindowMs) {
            recentFiles.push(rel)
            recentSet.add(rel)
          }
        } else if (st.isDirectory()) {
          const token = `dir:${Math.trunc(st.mtimeMs)}`
          fileStats[rel] = token
          statTokens.push(`${rel}:${token}`)
        }
      } catch (err) {
        if (err?.code === 'ENOENT') {
          fileStats[rel] = 'missing'
          statTokens.push(`${rel}:missing`)
        }
      }
    }
  }

  const digest = sha256Short({
    root,
    isGitRepo,
    headSha,
    dirtyFiles,
    gitStatusIndeterminate,
    statTokens,
  })

  return {
    configured: true,
    root,
    isGitRepo,
    headSha,
    dirtyFiles,
    gitStatusIndeterminate,
    recentFiles,
    scanTruncated,
    fileStats,
    digest,
  }
}

function statTokenForExistingFile(absPath) {
  if (typeof absPath !== 'string' || absPath === '') return null
  try {
    const st = lstatSync(absPath)
    if (st.isSymbolicLink() || !st.isFile()) return null
    return `${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {
    return null
  }
}

// Compare two multi-root workspace scan bundles for genuine mid-scan human activity without
// falsely tripping when cold vs warm OS caches hit `MAX_SCAN_MS` / `MAX_SCAN_DIR_ENTRIES` at
// different truncation counts on clean >600-file repositories.
export function didWorkspaceChangeBetweenScans(beforeBundle, afterBundle) {
  if (!beforeBundle || !afterBundle) return true
  const beforeEntries = Array.isArray(beforeBundle.entries) ? beforeBundle.entries : []
  const afterEntries = Array.isArray(afterBundle.entries) ? afterBundle.entries : []
  if (beforeEntries.length !== afterEntries.length) return true
  for (let i = 0; i < beforeEntries.length; i += 1) {
    const b = beforeEntries[i]
    const a = afterEntries[i]
    if (!b || !a || b.dir !== a.dir || !b.snapshot || !a.snapshot) return true
    const bs = b.snapshot
    const as = a.snapshot
    if (bs.digest === as.digest) continue
    if (bs.scanTruncated !== true && as.scanTruncated !== true) return true
    if (Boolean(bs.isGitRepo) !== Boolean(as.isGitRepo)) return true
    if (bs.headSha !== as.headSha) return true
    if (Boolean(bs.gitStatusIndeterminate) !== Boolean(as.gitStatusIndeterminate)) return true
    const bDirty = new Set(Array.isArray(bs.dirtyFiles) ? bs.dirtyFiles : [])
    const aDirty = new Set(Array.isArray(as.dirtyFiles) ? as.dirtyFiles : [])
    if (bDirty.size !== aDirty.size) return true
    for (const f of aDirty) {
      if (!bDirty.has(f)) return true
    }
    const bRecent = new Set(Array.isArray(bs.recentFiles) ? bs.recentFiles : [])
    const aRecent = new Set(Array.isArray(as.recentFiles) ? as.recentFiles : [])
    if (bRecent.size !== aRecent.size) return true
    for (const f of aRecent) {
      if (!bRecent.has(f)) return true
    }
    const bStats = bs.fileStats && typeof bs.fileStats === 'object' ? bs.fileStats : {}
    const aStats = as.fileStats && typeof as.fileStats === 'object' ? as.fileStats : {}
    for (const k of Object.keys(aStats)) {
      if (bStats[k] !== undefined) {
        if (bStats[k] !== aStats[k]) return true
      } else if (bs.scanTruncated !== true) {
        return true
      }
    }
    for (const k of Object.keys(bStats)) {
      if (aStats[k] !== undefined) continue
      if (as.scanTruncated !== true) return true
      const liveTok = statTokenForExistingFile(resolve(a.dir, k))
      if (liveTok === null || liveTok !== bStats[k]) return true
    }
  }
  return false
}

const MAX_MEMORY_FILE_BYTES = 256 * 1024
const MAX_MEMORY_TOTAL_BYTES = 1024 * 1024

// Source 1 (Universal): Unresolved, user-aligned commitments across a Bot's MEMORY.md
// and any overflowed topic `.md` files under `<home>/memory/bots/<botId>/`.
// Uses non-blocking async I/O with strict per-file and total byte caps so oversized or
// slow-filesystem files never block the Node host event loop.
export async function scanBotMemoryCommitments({ home, botId, nowMs = Date.now() }) {
  const botMemDir = join(home, 'memory', 'bots', String(botId))
  let dirEntries
  try {
    dirEntries = await readdirAsync(botMemDir, { withFileTypes: true })
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { signals: [], quarantined: [], mtimeKey: 'none', readable: true }
    }
    return { signals: [], quarantined: [], mtimeKey: 'unreadable', readable: false }
  }

  const mdFiles = dirEntries
    .filter(e => !e.isSymbolicLink() && e.isFile() && !e.name.startsWith('.') && e.name.toLowerCase().endsWith('.md'))
    .map(e => e.name)
    .sort((a, b) => (a === 'MEMORY.md' ? -1 : b === 'MEMORY.md' ? 1 : a.localeCompare(b)))

  if (mdFiles.length === 0) {
    return { signals: [], quarantined: [], mtimeKey: 'none', readable: true }
  }

  const today = todayIso(nowMs)
  const signals = []
  const quarantined = []
  const mtimeParts = []
  const seenFingerprints = new Set()
  let totalBytesRead = 0
  let degraded = false

  for (const fileName of mdFiles) {
    const filePath = join(botMemDir, fileName)
    let st
    try {
      st = await statAsync(filePath)
    } catch (err) {
      if (err?.code === 'ENOENT') continue
      return { signals: [], quarantined: [], mtimeKey: 'unreadable', readable: false }
    }
    if (!st.isFile()) continue
    if (st.size > MAX_MEMORY_FILE_BYTES || (totalBytesRead + st.size) > MAX_MEMORY_TOTAL_BYTES) {
      degraded = true
      mtimeParts.push(`${fileName}:oversized:${st.size}:${Math.trunc(st.mtimeMs)}`)
      continue
    }
    let content = ''
    try {
      content = await readFileAsync(filePath, 'utf8')
    } catch (err) {
      if (err?.code === 'ENOENT') continue
      return { signals: [], quarantined: [], mtimeKey: 'unreadable', readable: false }
    }
    totalBytesRead += st.size
    mtimeParts.push(`${fileName}:${st.size}:${Math.trunc(st.mtimeMs)}`)
    const parsed = parseMemory(content)

    for (const entry of parsed.entries ?? []) {
      if (!entry?.text || isExpired(entry, today)) continue
      const id = entryId(entry)
      const meta = entry.meta ?? {}
      const status = String(meta.status ?? '').toLowerCase()
      if (status === 'done' || status === 'completed' || status === 'closed' || status === 'dismissed') continue

      const hasCommitmentTag = COMMITMENT_TAG_RE.test(String(meta.kind ?? ''))
        || COMMITMENT_TAG_RE.test(String(meta.tag ?? ''))
        || COMMITMENT_TAG_RE.test(String(meta.tags ?? ''))
      const hasCommitmentCue = COMMITMENT_TEXT_RE.test(entry.text)
      if (!hasCommitmentTag && !hasCommitmentCue) continue

      const injection = detectPromptInjection(entry.text)
      if (injection.detected) {
        quarantined.push({
          source: 'memory',
          ref: `memory:${fileName}:${id}`,
          reason: 'prompt_injection_detected',
          matched: injection.matched,
        })
        continue
      }

      const cleanText = stripZeroWidth(entry.text).trim()
      const fingerprint = `memory:${botId}:${id}:${sha256Short(cleanText, 12)}`
      if (seenFingerprints.has(fingerprint)) continue
      seenFingerprints.add(fingerprint)
      // Distinguish explicit user-authored / user-confirmed commitments from Bot self-written
      // `bot_remember` entries (`source: "part N #seq"` / `"task ..."` / `"group \"...\" #seq"`
      // or non-user `by:`). Unconfirmed Bot-authored TODOs MUST surface as reviewable proposal
      // cards (never auto-wake).
      const explicitUserConfirmed = meta.confirmed === true
        || String(meta.confirmed ?? '').toLowerCase() === 'true'
        || meta.user_confirmed === true
        || String(meta.user_confirmed ?? '').toLowerCase() === 'true'
        || String(meta.by ?? '').trim().toLowerCase() === 'user'
      const isBotAuthored = /^(?:part|task|group|auto|bot)\b/i.test(String(meta.source ?? '').trim())
        || (typeof meta.by === 'string' && meta.by.trim() !== '' && meta.by.trim().toLowerCase() !== 'user')
      const userConfirmed = explicitUserConfirmed || !isBotAuthored
      const title = cleanText.length > 96 ? `${cleanText.slice(0, 93)}...` : cleanText
      const riskTier = classifySignalRisk({ title, summary: cleanText })
      signals.push({
        id: `mem-${id}`,
        fingerprint,
        source: 'memory',
        category: 'memory_commitment',
        title,
        summary: cleanText.slice(0, MAX_SIGNAL_SUMMARY),
        riskTier,
        requiresConfirmation: !userConfirmed,
        deliverableKind: 'draft_deliverable',
        provenance: {
          kind: 'memory_commitment',
          memoryId: id,
          sourceFile: fileName,
          added: meta.added ?? null,
          by: meta.by ?? null,
          source: meta.source ?? null,
          userConfirmed,
        },
        targetPaths: [],
        untrusted: true,
      })
    }
  }

  return {
    signals,
    quarantined,
    mtimeKey: mtimeParts.join('|') || 'none',
    readable: !degraded,
    ...(degraded ? { degraded: true } : {}),
  }
}

// Source 2 (Universal): Open threads recorded in a Bot's latest rolled-over segment handover note.
// Part rollover stores outgoing notes on `bot.segments` (inline `note` or `<home>/segment-notes/<safe>.md`,
// read canonically through `rt.readSegmentNoteAsync`), with `endedAt` marking when the rollover happened.
export async function scanBotHandoffThreads({
  home,
  bot,
  readSegmentNoteAsync = null,
  nowMs = Date.now(),
  idleThresholdMs = 5 * 60_000,
}) {
  const segments = Array.isArray(bot?.segments) ? bot.segments : []
  let targetSeg = null
  let hitCleanBoundary = false
  let cleanMarkerKey = 'clean'
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]
    if (!seg || typeof seg !== 'object') continue
    // Clean `/new-part` boundary: STOP here so older pre-clean handoff notes are never revived.
    if (seg.cleanPart === true) {
      hitCleanBoundary = true
      cleanMarkerKey = `clean:${seg.sessionId ?? i}:${Number.isFinite(seg.endedAt) ? Math.trunc(seg.endedAt) : 0}`
      break
    }
    if (seg.hasNote === true || typeof seg.note === 'string') {
      targetSeg = seg
      break
    }
  }

  if (hitCleanBoundary) {
    return { signals: [], quarantined: [], mtimeKey: cleanMarkerKey, readable: true, authoritative: true, cleanBoundary: true }
  }

  let latestPart = targetSeg?.sessionId ?? null
  let raw = ''
  let mtimeKey = 'none'

  if (targetSeg && latestPart) {
    const endedAt = Number.isFinite(targetSeg.endedAt) ? targetSeg.endedAt : null
    if (endedAt !== null && nowMs - endedAt < idleThresholdMs) {
      return { signals: [], quarantined: [], mtimeKey: `fresh:${Math.trunc(endedAt)}`, readable: true, authoritative: false }
    }
    const mdPath = join(home, 'segment-notes', segmentNoteFile(latestPart))
    if (typeof readSegmentNoteAsync === 'function') {
      let note
      try {
        note = await readSegmentNoteAsync(targetSeg)
      } catch {
        return { signals: [], quarantined: [], mtimeKey: 'unreadable', readable: false, authoritative: false }
      }
      if (typeof note === 'string') {
        raw = note
      } else {
        // `readSegmentNoteAsync` returns `undefined` on both ENOENT and I/O errors; verify
        // whether the backing note file is genuinely absent before treating empty as authoritative.
        let backingExists = false
        try {
          backingExists = statSync(mdPath).isFile()
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            return { signals: [], quarantined: [], mtimeKey: 'unreadable', readable: false, authoritative: false }
          }
        }
        if (backingExists) {
          return { signals: [], quarantined: [], mtimeKey: 'unreadable', readable: false, authoritative: false }
        }
      }
    } else if (typeof targetSeg.note === 'string') {
      raw = targetSeg.note
    } else {
      let st = null
      try {
        st = statSync(mdPath)
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          return { signals: [], quarantined: [], mtimeKey: 'unreadable', readable: false, authoritative: false }
        }
      }
      if (st?.isFile()) {
        if (endedAt === null && nowMs - st.mtimeMs < idleThresholdMs) {
          return { signals: [], quarantined: [], mtimeKey: `fresh:${Math.trunc(st.mtimeMs)}`, readable: true, authoritative: false }
        }
        try {
          raw = readFileSync(mdPath, 'utf8')
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            return { signals: [], quarantined: [], mtimeKey: 'unreadable', readable: false, authoritative: false }
          }
        }
      }
    }
    if (raw.trim() === '') {
      return { signals: [], quarantined: [], mtimeKey: `seg:${latestPart}:${endedAt ?? 0}:empty`, readable: true, authoritative: true }
    }
    mtimeKey = `seg:${latestPart}:${endedAt ?? 0}:${sha256Short(raw, 10)}`
  } else {
    // Fallback for legacy / direct segment-notes file lookups (only when no cleanPart boundary occurred)
    const parts = Array.isArray(bot?.parts) && bot.parts.length > 0 ? bot.parts : [bot?.sessionId ?? bot?.id].filter(Boolean)
    latestPart = parts.at(-1)
    if (!latestPart) return { signals: [], quarantined: [], mtimeKey: 'none', readable: true, authoritative: true }
    const candidates = [
      join(home, 'segment-notes', segmentNoteFile(latestPart)),
      join(home, 'segment-notes', `${latestPart}.txt`),
    ]
    let foundPath = null
    let st = null
    for (const candidate of candidates) {
      let s = null
      try {
        s = statSync(candidate)
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          return { signals: [], quarantined: [], mtimeKey: 'unreadable', readable: false, authoritative: false }
        }
      }
      if (s?.isFile()) { foundPath = candidate; st = s; break }
    }
    if (!foundPath || !st) return { signals: [], quarantined: [], mtimeKey: 'none', readable: true, authoritative: true }
    if (nowMs - st.mtimeMs < idleThresholdMs) {
      return { signals: [], quarantined: [], mtimeKey: `fresh:${Math.trunc(st.mtimeMs)}`, readable: true, authoritative: false }
    }
    try {
      raw = readFileSync(foundPath, 'utf8')
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { signals: [], quarantined: [], mtimeKey: 'none', readable: true, authoritative: true }
      }
      return { signals: [], quarantined: [], mtimeKey: 'unreadable', readable: false, authoritative: false }
    }
    if (raw.trim() === '') {
      return { signals: [], quarantined: [], mtimeKey: `${st.size}:${Math.trunc(st.mtimeMs)}:empty`, readable: true, authoritative: true }
    }
    mtimeKey = `${st.size}:${Math.trunc(st.mtimeMs)}`
  }
  const lines = raw.split(/\r?\n/)
  const extracted = []

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (SECTION_OPEN_THREADS_RE.test(trimmed)) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const cur = lines[j].trim()
        if (cur === '' && extracted.length > 0) break
        if (/^##\s/.test(cur)) break
        if (cur !== '' && !NONE_THREAD_RE.test(cur)) extracted.push(cur.replace(/^[-*•]\s+/, ''))
      }
      break
    }
    const bullet = BULLET_REMAINS_RE.exec(trimmed)
    if (bullet && bullet[1].trim() !== '' && !NONE_THREAD_RE.test(bullet[1].trim())) {
      extracted.push(bullet[1].trim())
      break
    }
  }

  const signals = []
  const quarantined = []
  const seenHashes = new Set()
  for (const item of extracted.slice(0, 3)) {
    const injection = detectPromptInjection(item)
    if (injection.detected) {
      quarantined.push({
        source: 'handoff',
        ref: `handoff:${latestPart}`,
        reason: 'prompt_injection_detected',
        matched: injection.matched,
      })
      continue
    }
    const clean = stripZeroWidth(item).trim()
    if (clean === '') continue
    // Stable content-bound identity (independent of rolling `latestPart`, extra whitespace,
    // or case) so dismissed/delivered handoff threads NEVER resurrect across part rollovers;
    // the originating `partId` stays in `provenance`.
    const normalized = clean.replace(/\s+/g, ' ').toLowerCase()
    const hash = sha256Short(normalized, 12)
    if (seenHashes.has(hash)) continue
    seenHashes.add(hash)
    signals.push({
      id: `handoff-${hash}`,
      fingerprint: `handoff:${bot.id}:${hash}`,
      source: 'handoff',
      category: 'open_thread',
      title: clean.length > 96 ? `${clean.slice(0, 93)}...` : clean,
      summary: clean.slice(0, MAX_SIGNAL_SUMMARY),
      riskTier: classifySignalRisk({ title: clean, summary: clean }),
      deliverableKind: 'draft_deliverable',
      provenance: {
        kind: 'handoff_open_thread',
        partId: latestPart,
      },
      targetPaths: [],
      untrusted: true,
    })
  }

  return { signals, quarantined, mtimeKey, readable: true, authoritative: true }
}

// Normalizes and filters signals from host-registered external sources (e.g. Watch,
// Script Schedules, CI/issue adapters, or tests): enforces collision/ownership fences
// (`maintainer` label, assigned to someone else, already linked open work) and zero-token
// prompt-injection quarantine before any LLM is ever touched.
export function filterExternalSignals(rawSignals = [], { botId }) {
  const signals = []
  const quarantined = []
  const skipped = []

  for (const raw of Array.isArray(rawSignals) ? rawSignals : []) {
    if (!raw || typeof raw !== 'object') continue

    // Collision & ownership fence (B5)
    const labels = Array.isArray(raw.labels) ? raw.labels.map(l => String(l).toLowerCase()) : []
    const assignees = Array.isArray(raw.assignees) ? raw.assignees.filter(Boolean) : []
    if (labels.includes('maintainer')) {
      skipped.push({ ref: raw.id ?? raw.fingerprint ?? raw.title, reason: 'ownership_maintainer_label' })
      continue
    }
    if (assignees.length > 0 && raw.assignedToSelf !== true) {
      skipped.push({ ref: raw.id ?? raw.fingerprint ?? raw.title, reason: 'ownership_assigned_to_other' })
      continue
    }
    if (raw.hasOpenDelivery === true || raw.hasOpenPr === true) {
      skipped.push({ ref: raw.id ?? raw.fingerprint ?? raw.title, reason: 'collision_existing_open_delivery' })
      continue
    }

    const titleRaw = String(raw.title ?? '').trim()
    const summaryRaw = String(raw.summary ?? raw.body ?? '').trim()
    if (titleRaw === '' && summaryRaw === '') continue

    // Zero-token prompt injection firewall (B7)
    const injection = detectPromptInjection(`${titleRaw}\n${summaryRaw}`)
    if (injection.detected) {
      quarantined.push({
        source: String(raw.source ?? 'external'),
        ref: String(raw.id ?? raw.fingerprint ?? titleRaw.slice(0, 48)),
        reason: 'prompt_injection_detected',
        matched: injection.matched,
      })
      continue
    }

    const title = stripZeroWidth(titleRaw || summaryRaw.slice(0, 96)).trim()
    const summary = stripZeroWidth(summaryRaw || title).trim().slice(0, MAX_SIGNAL_SUMMARY)
    const fingerprint = typeof raw.fingerprint === 'string' && raw.fingerprint.trim() !== ''
      ? raw.fingerprint.trim()
      : `${String(raw.source ?? 'external')}:${botId}:${sha256Short({ title, summary }, 14)}`

    const rawTiers = [raw.riskTier, raw.explicitTier].filter(v => v !== null && v !== undefined && v !== '')
    const resolvedTier = rawTiers.length === 0
      ? classifySignalRisk({ title, summary })
      : rawTiers
        .map(t => classifySignalRisk({ title, summary, explicitTier: t }))
        .reduce((highest, cur) => (['L0', 'L1', 'L2', 'L3'].indexOf(cur) > ['L0', 'L1', 'L2', 'L3'].indexOf(highest) ? cur : highest), 'L0')

    signals.push({
      id: typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id.trim() : `sig-${sha256Short(fingerprint, 10)}`,
      fingerprint,
      source: String(raw.source ?? 'external'),
      category: String(raw.category ?? raw.source ?? 'external_signal'),
      title: title.length > 110 ? `${title.slice(0, 107)}...` : title,
      summary,
      riskTier: resolvedTier,
      deliverableKind: String(raw.deliverableKind ?? 'draft_deliverable'),
      provenance: raw.provenance && typeof raw.provenance === 'object'
        ? raw.provenance
        : { kind: String(raw.source ?? 'external'), ref: raw.ref ?? raw.id ?? null },
      targetPaths: Array.isArray(raw.targetPaths) ? raw.targetPaths.filter(p => typeof p === 'string' && p.trim() !== '') : [],
      // All scanner-ingested signals are unconditionally treated as untrusted data.
      untrusted: true,
    })
  }

  return { signals, quarantined, skipped }
}
