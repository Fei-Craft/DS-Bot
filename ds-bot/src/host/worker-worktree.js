// Managed Git worktree isolation and canonical directory lock helpers for Workers.
// Kept strictly acyclic (never imports worker-journal.js or worker-sessions.js).
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path'
import { promisify } from 'node:util'
import { unquote } from './text.js'

const execFileAsync = promisify(execFile)

export const MANAGED_BRANCH_RE = /^ds-bot\/worker\/[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*$/
export const WORKTREE_MARKER_FILE = 'ds-bot-worktree.json'

const HEX_SHA_RE = /^[0-9a-f]{40,64}$/i
const SHORT_HEX_SHA_RE = /^[0-9a-f]{7,64}$/i
const DEFAULT_GIT_TIMEOUT_MS = 30_000
const MAX_COLLISION_ATTEMPTS = 16
const STRIPPED_GIT_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
  'GIT_SUPER_PREFIX',
  'GIT_CONFIG',
  'GIT_TERMINAL_PROMPT',
  'GIT_OPTIONAL_LOCKS',
])

function worktreeError(code, message, extra) {
  return Object.assign(new Error(message), { code, ...extra })
}

function pathApi(platform) {
  return platform === 'win32' ? win32 : posix
}

export function foldLockPath(dir, platform = process.platform) {
  if (typeof dir !== 'string' || dir === '') return ''
  const api = pathApi(platform)
  let normalized = api.resolve(dir)
  const { root } = api.parse(normalized)
  const sep = platform === 'win32' ? '\\' : '/'
  while (normalized.length > root.length && normalized.endsWith(sep)) {
    normalized = normalized.slice(0, -1)
  }
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized
}

export function lockKeyOf(dir, platform = process.platform) {
  return foldLockPath(dir, platform)
}

function isWithinKey(childKey, parentKey, sep) {
  if (!childKey || !parentKey) return false
  if (childKey === parentKey) return true
  const prefix = parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`
  return childKey.startsWith(prefix)
}

export function pathsOverlap(a, b, platform = process.platform) {
  const ka = lockKeyOf(a, platform)
  const kb = lockKeyOf(b, platform)
  if (!ka || !kb) return false
  const sep = platform === 'win32' ? '\\' : '/'
  return isWithinKey(ka, kb, sep) || isWithinKey(kb, ka, sep)
}

export function sameCanonicalPath(a, b, platform = process.platform) {
  const ka = lockKeyOf(a, platform)
  const kb = lockKeyOf(b, platform)
  return Boolean(ka && kb && ka === kb)
}

export function isWithinCanonical(child, parent, platform = process.platform) {
  const kc = lockKeyOf(child, platform)
  const kp = lockKeyOf(parent, platform)
  if (!kc || !kp) return false
  const sep = platform === 'win32' ? '\\' : '/'
  return isWithinKey(kc, kp, sep)
}

function isStrictlyWithinCanonical(child, parent, platform = process.platform) {
  const kc = lockKeyOf(child, platform)
  const kp = lockKeyOf(parent, platform)
  if (!kc || !kp || kc === kp) return false
  const sep = platform === 'win32' ? '\\' : '/'
  return isWithinKey(kc, kp, sep)
}

export function sanitizeGitEnv(baseEnv = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (STRIPPED_GIT_ENV_KEYS.has(upper) || upper.startsWith('GIT_CONFIG_')) continue
    env[key] = value
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  return env
}

export async function runGit(args, { cwd, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, env = process.env } = {}) {
  const { stdout, stderr } = await execFileAsync(
    'git',
    ['-c', 'core.fsmonitor=false', ...args],
    {
      ...(cwd !== undefined ? { cwd } : {}),
      env: sanitizeGitEnv(env),
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    },
  )
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
}

// Resolve existing path via realpath; for a not-yet-created leaf, resolve the
// deepest existing ancestor via realpath and re-join the remaining segments.
async function resolveCanonicalPath(targetPath) {
  const resolved = resolve(targetPath)
  const rest = []
  for (let at = resolved; ; at = dirname(at)) {
    const found = await realpath(at).catch(() => undefined)
    if (found !== undefined) return rest.length ? join(found, ...rest) : found
    const parent = dirname(at)
    if (parent === at) return resolved
    rest.unshift(basename(at))
  }
}

async function nearestExistingAncestor(targetPath) {
  const resolved = resolve(targetPath)
  for (let at = resolved; ; at = dirname(at)) {
    const info = await lstat(at).catch(() => undefined)
    if (info !== undefined) return { path: at, info }
    const parent = dirname(at)
    if (parent === at) return undefined
  }
}

async function isBareGitDir(dir) {
  const [head, objects, refs] = await Promise.all([
    lstat(join(dir, 'HEAD')).catch(() => undefined),
    lstat(join(dir, 'objects')).catch(() => undefined),
    lstat(join(dir, 'refs')).catch(() => undefined),
  ])
  return Boolean(head?.isFile() && objects?.isDirectory() && refs?.isDirectory())
}

export async function findEnclosingGitRepoRoot(dir) {
  if (typeof dir !== 'string' || dir === '' || dir.includes('\0')) return null
  const existing = await nearestExistingAncestor(dir)
  if (!existing) return null
  let current = await realpath(existing.path).catch(() => existing.path)
  const st = await stat(current).catch(() => undefined)
  if (st && !st.isDirectory()) current = dirname(current)
  for (let at = current; ; at = dirname(at)) {
    const dotGit = await lstat(join(at, '.git')).catch(() => undefined)
    if (dotGit !== undefined || await isBareGitDir(at)) {
      return await realpath(at).catch(() => at)
    }
    const parent = dirname(at)
    if (parent === at) break
  }
  return null
}

function collectDataRoots(rt) {
  return [rt?.dshHome, rt?.home, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(
    value => typeof value === 'string' && value !== '',
  )
}

async function overlapsDataRoots(rt, candidateReal) {
  for (const root of collectDataRoots(rt)) {
    const rootReal = await resolveCanonicalPath(root)
    if (pathsOverlap(candidateReal, rootReal)) return true
  }
  return false
}

export async function validateWorktreeRoot(
  rt,
  rawRoot,
  { botId, roomId, fromAgent = false, configuredRoots = [], allowedDirs = [] } = {},
) {
  if (typeof rawRoot !== 'string' || rawRoot.includes('\0')) {
    throw worktreeError('WORKTREE_ROOT_INVALID', 'Worktree root must be a valid absolute folder path.')
  }
  const text = unquote(rawRoot)
  if (text === '') {
    throw worktreeError('WORKTREE_ROOT_INVALID', 'Worktree root must be a non-empty absolute folder path.')
  }
  if (text.split(/[\\/]+/).includes('..')) {
    throw worktreeError('WORKTREE_ROOT_INVALID', 'Worktree root must not contain ".." path traversal segments.')
  }
  if (!isAbsolute(text)) {
    throw worktreeError('WORKTREE_ROOT_INVALID', `Worktree root must be an absolute path, not "${text}".`)
  }
  const resolved = resolve(text)
  const directStat = await lstat(resolved).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)))
  let real
  if (directStat) {
    if (directStat.isSymbolicLink()) {
      throw worktreeError('WORKTREE_ROOT_SYMLINK', `Worktree root "${text}" cannot be a symbolic link or junction.`)
    }
    if (!directStat.isDirectory()) {
      throw worktreeError('WORKTREE_ROOT_INVALID', `Worktree root "${text}" must be a directory.`)
    }
    real = await realpath(resolved)
  } else {
    const ancestor = await nearestExistingAncestor(resolved)
    if (ancestor) {
      if (ancestor.info.isSymbolicLink()) {
        const targetReal = await realpath(ancestor.path).catch(() => undefined)
        if (targetReal === undefined) {
          throw worktreeError('WORKTREE_ROOT_SYMLINK', `Worktree root parent "${ancestor.path}" is a broken symbolic link.`)
        }
      }
      const ancestorStat = await stat(ancestor.path).catch(() => undefined)
      if (!ancestorStat || !ancestorStat.isDirectory()) {
        throw worktreeError('WORKTREE_ROOT_INVALID', `Worktree root parent "${ancestor.path}" is not a directory.`)
      }
    }
    real = await resolveCanonicalPath(resolved)
  }

  // Hard security guards: always enforced for both user config and Agent worktree_root.
  if (await overlapsDataRoots(rt, real)) {
    throw worktreeError('WORKTREE_ROOT_FORBIDDEN', `Worktree root "${real}" overlaps protected DS Bot/DSH data directories.`)
  }
  if (typeof rt?.guarded === 'function' && await rt.guarded(real)) {
    throw worktreeError('WORKTREE_ROOT_FORBIDDEN', `Worktree root "${real}" is inside or around protected DeepSeek Harness data.`)
  }
  if (typeof rt?.privateClash === 'function') {
    const clash = await rt.privateClash(real, roomId ? {} : (botId ? { except: botId } : {}))
    if (clash) {
      throw worktreeError('WORKTREE_ROOT_FORBIDDEN', `Worktree root "${real}" conflicts with private Bot "${clash.name ?? clash.id ?? 'private'}".`)
    }
  }
  const enclosingRepo = await findEnclosingGitRepoRoot(real)
  if (enclosingRepo) {
    throw worktreeError('WORKTREE_ROOT_IN_GIT_REPO', `Worktree root "${real}" cannot be placed inside Git repository "${enclosingRepo}".`)
  }

  if (fromAgent === true) {
    const bases = [...(configuredRoots ?? []), ...(allowedDirs ?? [])].filter(
      dir => typeof dir === 'string' && dir.trim() !== '',
    )
    const canonicalBases = await Promise.all(bases.map(base => resolveCanonicalPath(base)))
    if (!canonicalBases.some(base => isWithinCanonical(real, base))) {
      throw worktreeError('WORKTREE_ROOT_OUT_OF_SCOPE', `Agent-specified worktree_root "${real}" is outside authorized directories.`)
    }
  }

  return { path: real, folded: lockKeyOf(real) }
}

export async function defaultWorktreeRoot(rt) {
  const anchor = (typeof rt?.dshHome === 'string' && rt.dshHome !== '')
    ? rt.dshHome
    : (typeof rt?.home === 'string' && rt.home !== '' ? rt.home : undefined)
  if (anchor) {
    const anchorReal = await resolveCanonicalPath(anchor)
    const parent = dirname(anchorReal)
    if (parent !== anchorReal) {
      const candidate = join(parent, 'ds-bot-worktrees')
      const candidateReal = await resolveCanonicalPath(candidate)
      const direct = await lstat(candidateReal).catch(() => undefined)
      const invalidExisting = Boolean(direct && (direct.isSymbolicLink() || !direct.isDirectory()))
      const blocked = invalidExisting
        || await overlapsDataRoots(rt, candidateReal)
        || (typeof rt?.guarded === 'function' && await rt.guarded(candidateReal))
        || Boolean(await findEnclosingGitRepoRoot(candidateReal))
      if (!blocked) return candidateReal
    }
    const suffix = createHash('sha256').update(foldLockPath(anchorReal)).digest('hex').slice(0, 12)
    const tmpBase = await realpath(tmpdir()).catch(() => resolve(tmpdir()))
    return join(tmpBase, `ds-bot-worktrees-${suffix}`)
  }
  const suffix = createHash('sha256').update('ds-bot-default').digest('hex').slice(0, 12)
  const tmpBase = await realpath(tmpdir()).catch(() => resolve(tmpdir()))
  return join(tmpBase, `ds-bot-worktrees-${suffix}`)
}

export async function resolveWorktreeRoot(
  rt,
  { explicitRoot, bot, roomId, workerConfig, allowedDirs = [] } = {},
) {
  const botId = bot?.id
  const teamCandidate = (typeof workerConfig?.worktreeRoot === 'string' && workerConfig.worktreeRoot.trim() !== '')
    ? workerConfig.worktreeRoot
    : (typeof rt?.config?.worktreeRoot === 'string' && rt.config.worktreeRoot.trim() !== '')
      ? rt.config.worktreeRoot
      : undefined
  const botCandidate = (typeof bot?.worktreeRoot === 'string' && bot.worktreeRoot.trim() !== '')
    ? bot.worktreeRoot
    : undefined

  // Tier 1: task-explicit worktree_root from Agent (must stay within authorized bases).
  if (explicitRoot !== undefined) {
    const configuredRoots = []
    for (const candidate of [botCandidate, teamCandidate]) {
      if (!candidate) continue
      try {
        const valid = await validateWorktreeRoot(rt, candidate, { botId, roomId, fromAgent: false })
        configuredRoots.push(valid.path)
      } catch {
        // Ignore invalid/stale user config roots when computing authorized scope.
      }
    }
    const validated = await validateWorktreeRoot(rt, explicitRoot, {
      botId, roomId, fromAgent: true, configuredRoots, allowedDirs,
    })
    return { root: validated.path, source: 'task' }
  }

  // Tier 2: Bot-level configured worktreeRoot.
  if (botCandidate !== undefined) {
    const validated = await validateWorktreeRoot(rt, botCandidate, { botId, roomId, fromAgent: false })
    return { root: validated.path, source: 'bot' }
  }

  // Tier 3: Team-level configured worktreeRoot.
  if (teamCandidate !== undefined) {
    const validated = await validateWorktreeRoot(rt, teamCandidate, { botId, roomId, fromAgent: false })
    return { root: validated.path, source: 'team' }
  }

  // Tier 4: Default fallback outside dshHome.
  const fallback = await defaultWorktreeRoot(rt)
  const validated = await validateWorktreeRoot(rt, fallback, { botId, roomId, fromAgent: false })
  return { root: validated.path, source: 'default' }
}

export async function isInsideManagedWorktreeRoot(rt, candidateReal, { bot, workerConfig, bots } = {}) {
  if (typeof candidateReal !== 'string' || candidateReal === '') return false
  const canonicalCandidate = await resolveCanonicalPath(candidateReal)
  const roots = []
  try {
    roots.push(await defaultWorktreeRoot(rt))
  } catch { /* ignore if rt is incomplete */ }
  for (const raw of [
    workerConfig?.worktreeRoot,
    rt?.state?.prefs?.workerConfig?.worktreeRoot,
    rt?.config?.worktreeRoot,
    bot?.worktreeRoot,
  ]) {
    if (typeof raw === 'string' && raw.trim() !== '') roots.push(raw)
  }
  const botEntries = Array.isArray(bots)
    ? bots
    : bots && typeof bots === 'object'
      ? Object.values(bots)
      : Object.values(rt?.state?.bots ?? {})
  for (const entry of botEntries) {
    if (typeof entry?.worktreeRoot === 'string' && entry.worktreeRoot.trim() !== '') {
      roots.push(entry.worktreeRoot)
    }
  }
  for (const rawRoot of roots) {
    try {
      const canonicalRoot = await resolveCanonicalPath(rawRoot)
      if (isWithinCanonical(canonicalCandidate, canonicalRoot)) return true
    } catch { /* skip malformed config entry */ }
  }
  return false
}

function safeRelativeSubdir(parentReal, childReal) {
  if (sameCanonicalPath(parentReal, childReal)) return ''
  const rel = relative(parentReal, childReal)
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel
  if (!isWithinCanonical(childReal, parentReal)) return null
  const splitSegs = p => resolve(p).split(/[\\/]+/).filter(Boolean)
  const parentSegs = splitSegs(parentReal)
  const childSegs = splitSegs(childReal)
  if (childSegs.length <= parentSegs.length) return ''
  return join(...childSegs.slice(parentSegs.length))
}

export async function verifyGitWorktreeSource(sourceDir) {
  if (typeof sourceDir !== 'string' || sourceDir === '') {
    throw worktreeError('WORKSPACE_NOT_GIT', 'Git worktree isolation requires an existing Git repository folder.')
  }
  let realSource
  try {
    realSource = await realpath(sourceDir)
    const st = await stat(realSource)
    if (!st.isDirectory()) throw new Error('not a directory')
  } catch {
    throw worktreeError('WORKSPACE_NOT_GIT', `Source folder "${sourceDir}" is unavailable.`)
  }

  let toplevelRaw
  try {
    const { stdout } = await runGit(['-C', realSource, 'rev-parse', '--show-toplevel'])
    toplevelRaw = stdout.trim()
  } catch {
    throw worktreeError('WORKSPACE_NOT_GIT', `Folder "${realSource}" is not inside a Git repository.`)
  }
  if (!toplevelRaw) {
    throw worktreeError('WORKSPACE_NOT_GIT', `Folder "${realSource}" is not inside a Git repository.`)
  }
  const repoRoot = await realpath(toplevelRaw).catch(() => resolve(toplevelRaw))

  let baseRevision
  try {
    const { stdout } = await runGit(['-C', repoRoot, 'rev-parse', '--verify', 'HEAD'])
    baseRevision = stdout.trim()
  } catch {
    throw worktreeError('WORKSPACE_NO_COMMITS', `Git repository "${repoRoot}" has no commits yet; create an initial commit before using worktree isolation.`)
  }
  if (!HEX_SHA_RE.test(baseRevision)) {
    throw worktreeError('WORKSPACE_NO_COMMITS', `Git repository "${repoRoot}" does not have a valid HEAD commit.`)
  }

  const relSubdir = safeRelativeSubdir(repoRoot, realSource)
  if (relSubdir === null) {
    throw worktreeError('WORKSPACE_NOT_GIT', `Folder "${realSource}" is not contained inside Git repository "${repoRoot}".`)
  }
  if (relSubdir !== '') {
    const posixSubdir = relSubdir.split(/[\\/]+/).join('/')
    try {
      const { stdout } = await runGit(['-C', repoRoot, 'cat-file', '-t', `${baseRevision}:${posixSubdir}`])
      if (stdout.trim() !== 'tree') {
        throw new Error('not a tree')
      }
    } catch {
      throw worktreeError(
        'WORKTREE_SUBDIR_MISSING',
        `Subdirectory "${relSubdir}" does not exist in committed HEAD (${baseRevision.slice(0, 7)}). Commit it first or target the repository root.`,
      )
    }
  }

  return { sourceDir: realSource, repoRoot, baseRevision, relSubdir }
}

function shortSlug(value, fallback, maxLen = 12) {
  const cleaned = String(value ?? '')
    .replace(/^worker:/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
  const trimmed = cleaned.slice(0, maxLen).replace(/[-_]+$/g, '')
  return trimmed && /^[a-z0-9]/.test(trimmed) ? trimmed : fallback
}

async function gitBranchExists(repoRoot, branch) {
  try {
    await runGit(['-C', repoRoot, 'show-ref', '--verify', '--quiet', '--', `refs/heads/${branch}`])
    return true
  } catch (err) {
    // Exit 1 with empty stderr is Git's documented "ref not found" signal.
    if (err?.code === 1 && !String(err?.stderr ?? '').trim()) return false
    throw err
  }
}

export async function createManagedWorktree({ sourceDir, worktreeRoot, botId, workerId }) {
  const { repoRoot, baseRevision, relSubdir } = await verifyGitWorktreeSource(sourceDir)
  if (typeof worktreeRoot !== 'string' || worktreeRoot === '') {
    throw worktreeError('WORKTREE_ROOT_INVALID', 'Worktree root is required.')
  }

  await mkdir(worktreeRoot, { recursive: true })
  const rootLstat = await lstat(worktreeRoot)
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw worktreeError('WORKTREE_ROOT_SYMLINK', `Worktree root "${worktreeRoot}" must be a real directory (not a symlink or junction).`)
  }
  const realRoot = await realpath(worktreeRoot)

  let sourceDirty = false
  try {
    const { stdout } = await runGit(['-C', repoRoot, 'status', '--porcelain'])
    sourceDirty = stdout.trim().length > 0
  } catch {
    sourceDirty = true
  }

  const botShort = shortSlug(botId, 'bot', 12)
  const workerBase = shortSlug(workerId, 'task', 16)
  let targetPath = ''
  let branch = ''
  for (let attempt = 0; attempt < MAX_COLLISION_ATTEMPTS; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${randomBytes(3).toString('hex')}`
    const workerSlug = `${workerBase}${suffix}`
    const dirName = `wt-${botShort.slice(0, 8)}-${workerBase.slice(0, 12)}${suffix}`
    const candidatePath = join(realRoot, dirName)
    const candidateBranch = `ds-bot/worker/${botShort}/${workerSlug}`
    if (!MANAGED_BRANCH_RE.test(candidateBranch)) continue
    const existsOnDisk = await lstat(candidatePath).then(() => true, err => (err?.code === 'ENOENT' ? false : Promise.reject(err)))
    if (existsOnDisk) continue
    if (await gitBranchExists(repoRoot, candidateBranch)) continue
    targetPath = candidatePath
    branch = candidateBranch
    break
  }
  if (!targetPath || !branch) {
    throw worktreeError('WORKTREE_COLLISION', 'Could not allocate a unique worktree directory and branch name.')
  }

  await runGit(['-C', repoRoot, 'worktree', 'add', '-b', branch, '--', targetPath, baseRevision])

  let realWorktreePath = targetPath
  let markerPath = ''
  try {
    const wtStat = await lstat(targetPath)
    if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
      throw worktreeError('WORKTREE_INVALID', 'Created worktree path is not a real directory.')
    }
    realWorktreePath = await realpath(targetPath)
    if (!isStrictlyWithinCanonical(realWorktreePath, realRoot)) {
      throw worktreeError('WORKTREE_INVALID', 'Created worktree escaped its managed root directory.')
    }

    // Store controlled metadata inside the worktree's private gitdir so the working tree stays 100% clean.
    const { stdout: gitDirOut } = await runGit(['-C', realWorktreePath, 'rev-parse', '--git-dir'])
    const gitDir = resolve(realWorktreePath, gitDirOut.trim())
    const realGitDir = await realpath(gitDir)
    if (isWithinCanonical(realGitDir, realWorktreePath)) {
      throw worktreeError('WORKTREE_INVALID', 'Managed worktree gitdir must be separate from its working tree.')
    }
    markerPath = join(realGitDir, WORKTREE_MARKER_FILE)
    const createdAt = Date.now()
    const marker = {
      managedBy: 'ds-bot',
      version: 1,
      workerId: workerId ?? null,
      botId: botId ?? null,
      branch,
      repoRoot,
      root: realRoot,
      path: realWorktreePath,
      baseRevision,
      createdAt,
    }
    await writeFile(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8')

    let workDir = realWorktreePath
    if (relSubdir !== '') {
      const candidateSubdir = join(realWorktreePath, relSubdir)
      const subStat = await stat(candidateSubdir).catch(() => undefined)
      if (!subStat?.isDirectory()) {
        throw worktreeError(
          'WORKTREE_SUBDIR_MISSING',
          `Subdirectory "${relSubdir}" was not present in checked-out worktree (${baseRevision.slice(0, 7)}).`,
        )
      }
      const realSubdir = await realpath(candidateSubdir)
      if (!isWithinCanonical(realSubdir, realWorktreePath)) {
        throw worktreeError('WORKTREE_INVALID', `Subdirectory "${relSubdir}" resolved outside the managed worktree.`)
      }
      workDir = realSubdir
    }

    return {
      path: realWorktreePath,
      workDir,
      branch,
      repoRoot,
      baseRevision,
      root: realRoot,
      status: 'active',
      sourceDirty,
      markerPath,
      createdAt,
    }
  } catch (err) {
    await rollbackManagedWorktree({ path: realWorktreePath, branch, repoRoot, root: realRoot, markerPath })
    throw err
  }
}

function parseWorktreePorcelain(stdout) {
  const entries = []
  const blocks = String(stdout ?? '').trim().split(/\r?\n\r?\n/)
  for (const block of blocks) {
    if (!block.trim()) continue
    const entry = {
      worktree: '',
      head: null,
      branchRef: null,
      branch: null,
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    }
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trimEnd()
      if (line.startsWith('worktree ')) entry.worktree = line.slice('worktree '.length)
      else if (line.startsWith('HEAD ')) entry.head = line.slice('HEAD '.length).trim()
      else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim()
        entry.branchRef = ref
        entry.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null
      } else if (line === 'detached') entry.detached = true
      else if (line === 'bare') entry.bare = true
      else if (line === 'locked' || line.startsWith('locked ')) entry.locked = true
      else if (line === 'prunable' || line.startsWith('prunable ')) entry.prunable = true
    }
    if (entry.worktree) entries.push(entry)
  }
  return entries
}

async function readControlledMarker(markerPath, worktree) {
  try {
    const st = await lstat(markerPath)
    if (st.isSymbolicLink() || !st.isFile()) return { valid: false, marker: null }
    const raw = await readFile(markerPath, 'utf8')
    const marker = JSON.parse(raw)
    const valid = Boolean(
      marker
      && marker.managedBy === 'ds-bot'
      && marker.version === 1
      && typeof marker.branch === 'string'
      && MANAGED_BRANCH_RE.test(marker.branch)
      && marker.branch === worktree.branch
      && typeof marker.path === 'string'
      && sameCanonicalPath(marker.path, worktree.path)
      && typeof marker.root === 'string'
      && sameCanonicalPath(marker.root, worktree.root)
      && typeof marker.repoRoot === 'string'
      && sameCanonicalPath(marker.repoRoot, worktree.repoRoot),
    )
    return { valid, marker }
  } catch {
    return { valid: false, marker: null }
  }
}

export async function inspectManagedWorktree(worktree) {
  const result = {
    managed: false,
    exists: false,
    isSymlink: false,
    registered: false,
    porcelainBranch: null,
    porcelainHead: null,
    markerValid: false,
    marker: null,
    dirty: false,
    aheadCount: 0,
    inspectionFailed: false,
    reason: null,
  }
  if (!worktree || typeof worktree.path !== 'string' || typeof worktree.root !== 'string'
    || typeof worktree.repoRoot !== 'string' || typeof worktree.branch !== 'string') {
    result.inspectionFailed = true
    result.reason = 'Incomplete worktree metadata.'
    return result
  }

  const rootStat = await lstat(worktree.root).catch(() => undefined)
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    result.inspectionFailed = true
    result.reason = 'Managed worktree root is not a real directory.'
    return result
  }
  const canonicalRoot = await resolveCanonicalPath(worktree.root)
  if (!isStrictlyWithinCanonical(worktree.path, canonicalRoot)) {
    result.inspectionFailed = true
    result.reason = 'Worktree path is outside its managed root.'
    return result
  }

  const pathStat = await lstat(worktree.path).catch(err => (err?.code === 'ENOENT' ? null : undefined))
  if (pathStat === undefined) {
    result.inspectionFailed = true
    result.reason = 'Failed to inspect worktree path.'
    return result
  }
  let realPath = null
  if (pathStat !== null) {
    result.exists = true
    if (pathStat.isSymbolicLink()) {
      result.isSymlink = true
      result.inspectionFailed = true
      result.reason = 'Worktree path is a symbolic link or junction.'
      return result
    }
    if (!pathStat.isDirectory()) {
      result.inspectionFailed = true
      result.reason = 'Worktree path is not a directory.'
      return result
    }
    realPath = await realpath(worktree.path).catch(() => null)
    if (!realPath || !sameCanonicalPath(realPath, worktree.path) || !isStrictlyWithinCanonical(realPath, canonicalRoot)) {
      result.inspectionFailed = true
      result.reason = 'Worktree path canonical identity mismatch.'
      return result
    }
  }

  // Check live registration in `git worktree list --porcelain`.
  try {
    const { stdout } = await runGit(['-C', worktree.repoRoot, 'worktree', 'list', '--porcelain'])
    const entries = parseWorktreePorcelain(stdout)
    for (const entry of entries) {
      const entryCanonical = await realpath(entry.worktree).catch(() => entry.worktree)
      if (sameCanonicalPath(entryCanonical, worktree.path) || sameCanonicalPath(entry.worktree, worktree.path)) {
        result.registered = true
        result.porcelainBranch = entry.branch
        result.porcelainHead = entry.head
        break
      }
    }
  } catch (err) {
    result.inspectionFailed = true
    result.reason = `Failed to list Git worktrees: ${err?.message ?? err}`
    return result
  }

  if (!result.exists) {
    result.inspectionFailed = true
    result.reason = 'Worktree directory does not exist on disk.'
    return result
  }

  // Read controlled metadata marker from the worktree's private gitdir.
  try {
    const { stdout: gitDirOut } = await runGit(['-C', realPath, 'rev-parse', '--git-dir'])
    const gitDir = resolve(realPath, gitDirOut.trim())
    const realGitDir = await realpath(gitDir)
    if (!isWithinCanonical(realGitDir, realPath)) {
      const markerCheck = await readControlledMarker(join(realGitDir, WORKTREE_MARKER_FILE), worktree)
      result.markerValid = markerCheck.valid
      result.marker = markerCheck.marker
    }
  } catch (err) {
    result.inspectionFailed = true
    result.reason = `Failed to inspect worktree gitdir: ${err?.message ?? err}`
    return result
  }

  if (!result.markerValid) {
    result.inspectionFailed = true
    result.reason = 'Controlled ds-bot worktree metadata marker is missing or mismatched.'
    return result
  }

  if (!result.registered) {
    result.inspectionFailed = true
    result.reason = 'Worktree is not registered in live Git worktree list.'
    return result
  }

  // Inspect working tree cleanliness and unmerged commits ahead of baseRevision.
  try {
    const { stdout: statusOut } = await runGit(['-C', realPath, 'status', '--porcelain'])
    result.dirty = statusOut.trim().length > 0
  } catch (err) {
    result.inspectionFailed = true
    result.reason = `Failed to inspect worktree status: ${err?.message ?? err}`
    return result
  }

  const baseRev = result.marker?.baseRevision ?? worktree.baseRevision
  if (typeof baseRev !== 'string' || !SHORT_HEX_SHA_RE.test(baseRev)) {
    result.inspectionFailed = true
    result.reason = 'Missing or invalid worktree baseRevision.'
    return result
  }
  try {
    const { stdout: countOut } = await runGit(['-C', realPath, 'rev-list', '--count', `${baseRev}..HEAD`])
    const count = Number.parseInt(countOut.trim(), 10)
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('invalid commit count')
    result.aheadCount = count
  } catch (err) {
    result.inspectionFailed = true
    result.reason = `Failed to count commits ahead of base revision: ${err?.message ?? err}`
    return result
  }

  result.managed = true
  return result
}

export async function cleanupManagedWorktree(worktree, { force = false } = {}) {
  const info = await inspectManagedWorktree(worktree)

  // Unconditional safety checks (even under force: true): never touch unmarked,
  // unregistered, symlinked, or out-of-root directories.
  if (info.isSymlink || !info.markerValid || !info.registered || !info.exists) {
    throw worktreeError('WORKTREE_UNMANAGED', info.reason ?? 'Refusing to remove unmanaged or unregistered worktree.')
  }

  if (!force) {
    if (info.inspectionFailed) {
      throw worktreeError('WORKTREE_INSPECTION_FAILED', info.reason ?? 'Worktree inspection failed; refusing to remove without force.')
    }
    if (info.dirty) {
      throw worktreeError('WORKTREE_DIRTY', 'Worktree has uncommitted changes; commit/stash them or pass force: true to discard.')
    }
    if (info.aheadCount > 0) {
      throw worktreeError(
        'WORKTREE_UNMERGED',
        `Worktree has ${info.aheadCount} unmerged commit(s) ahead of base revision; merge them or pass force: true to discard.`,
      )
    }
  }

  const removeArgs = ['-C', worktree.repoRoot, 'worktree', 'remove', ...(force ? ['--force'] : []), '--', worktree.path]
  await runGit(removeArgs)

  let deletedBranch = null
  let branchWarning
  if (
    typeof info.porcelainBranch === 'string'
    && info.porcelainBranch === worktree.branch
    && MANAGED_BRANCH_RE.test(info.porcelainBranch)
  ) {
    try {
      await runGit(['-C', worktree.repoRoot, 'branch', force ? '-D' : '-d', '--', info.porcelainBranch])
      deletedBranch = info.porcelainBranch
    } catch (error) {
      // When `!force` already verified `aheadCount === 0` (no unmerged commits on the managed
      // branch), `branch -d` can still refuse if the main repo reset/checked out a different ref.
      // Force-delete the managed branch safely rather than stranding an already-removed worktree.
      if (!force && info.aheadCount === 0) {
        try {
          await runGit(['-C', worktree.repoRoot, 'branch', '-D', '--', info.porcelainBranch])
          deletedBranch = info.porcelainBranch
        } catch (fallbackError) {
          branchWarning = fallbackError?.message ?? String(fallbackError)
        }
      } else {
        branchWarning = error?.message ?? String(error)
      }
    }
  }

  return { cleaned: true, removedPath: worktree.path, deletedBranch, ...(branchWarning ? { branchWarning } : {}) }
}

export async function rollbackManagedWorktree(worktree) {
  if (!worktree || typeof worktree.path !== 'string' || typeof worktree.repoRoot !== 'string') {
    return { rolledBack: false }
  }
  try {
    await cleanupManagedWorktree(worktree, { force: true })
    return { rolledBack: true }
  } catch {
    // Fallback for failures occurring after `git worktree add` but before marker write.
  }
  try {
    if (typeof worktree.root === 'string' && isStrictlyWithinCanonical(worktree.path, worktree.root)) {
      const st = await lstat(worktree.path).catch(() => undefined)
      if (!st || !st.isSymbolicLink()) {
        await runGit(['-C', worktree.repoRoot, 'worktree', 'remove', '--force', '--', worktree.path]).catch(() => {})
      }
    }
    if (typeof worktree.branch === 'string' && MANAGED_BRANCH_RE.test(worktree.branch)) {
      await runGit(['-C', worktree.repoRoot, 'branch', '-D', '--', worktree.branch]).catch(() => {})
    }
    return { rolledBack: true }
  } catch (err) {
    return { rolledBack: false, error: err }
  }
}
