// A read-only view of the Git repository behind a Session's working folder, for a
// side-panel commit tree. Every invocation goes through runGit, which runs only the
// subcommands in READ_ONLY_SUBCOMMANDS and always passes --no-optional-locks, so no
// call can refresh the index, lock a ref or write anything to the repository.
import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { within } from './folders.js'
import { isInjectedGitConfigEnvKey } from './git-config-env.js'

const execFileAsync = promisify(execFile)

export const READ_ONLY_SUBCOMMANDS = new Set([
  'rev-parse', 'log', 'rev-list', 'for-each-ref', 'tag', 'branch', 'status', 'show',
])

const WEIGHTS = {
  quick: { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
  medium: { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
  heavy: { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 },
}

const STATUS_ENTRY_MAX = 60
const FILTER_MAX = 120
const LIMIT_DEFAULT = 200
const LIMIT_MAX = 400
const REF_RE = /^(?!-)[A-Za-z0-9._/+^-]{1,200}$/
const SHA_RE = /^[0-9a-fA-F]{4,64}$/
const LOG_FORMAT = '%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%D%x1e'
const COMMIT_FORMAT = '%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%s%x1f%B'
// for-each-ref has no %x1f atom, so these records are tab separated; a ref name holds no tab.
const BRANCH_FORMAT = '%(refname)\t%(upstream:short)\t%(HEAD)'
const REMOTE_FORMAT = '%(refname)\t%(refname:short)'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })
const notFound = message => Object.assign(new Error(message), { code: 'bot/not-found' })
const foldKey = path => (process.platform === 'win32' ? path.toLowerCase() : path)

// DSH's scrubbedParentEnv() can leave a half-injected GIT_CONFIG_* group behind, which
// makes git exit 128 (see git-config-env.js), so the whole group goes. No call may prompt
// for credentials or lazily fetch from a remote.
const gitEnv = () => {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string' || isInjectedGitConfigEnvKey(key)) continue
    env[key] = value
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_NO_LAZY_FETCH = '1'
  return env
}

const runGit = async (dir, subcommand, args, weight = 'quick') => {
  if (!READ_ONLY_SUBCOMMANDS.has(subcommand)) throw refused(`git ${subcommand} is not a read-only command`)
  const { timeout, maxBuffer } = WEIGHTS[weight]
  try {
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-C', dir, subcommand, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer,
      env: gitEnv(),
    })
    return stdout
  } catch (error) {
    // stderr can name paths outside the allowed roots and remotes that carry credentials.
    const timedOut = error?.killed === true || error?.code === 'ETIMEDOUT'
    throw Object.assign(new Error(`git ${subcommand} ${timedOut ? 'timed out' : 'failed'}`), {
      code: 'bot/refused',
      gitTimedOut: timedOut,
    })
  }
}

// A read that fails without timing out: an unborn HEAD, an unknown object, a folder that
// is no repository. The caller decides what that failure means.
const tryGit = async (dir, subcommand, args, weight) => {
  try {
    return await runGit(dir, subcommand, args, weight)
  } catch (error) {
    if (error?.gitTimedOut === true) throw error
    return undefined
  }
}

const realPathOf = async (rt, path) => {
  for (const resolveReal of [rt.realBeyond, rt.real]) {
    try {
      const found = await resolveReal?.call(rt, path)
      if (typeof found === 'string' && found !== '') return found
    } catch { /* the next resolver, then the path as written */ }
  }
  return resolve(path)
}

const canonicalDir = async (rt, folder) => {
  if (typeof folder !== 'string' || folder === '') return undefined
  return await realPathOf(rt, folder)
}

// Every folder this request may read a repository from: the Session's own working root
// first, then its authorized extra project folders (side-app.js's allowedRootsOf).
const allowedRootsOf = async (rt, session, sessionId) => {
  const roots = []
  const seen = new Set()
  const add = async (rawDir) => {
    const dir = await canonicalDir(rt, rawDir)
    if (dir === undefined || seen.has(foldKey(dir))) return
    seen.add(foldKey(dir))
    roots.push(dir)
  }
  let primary
  try {
    primary = rt.sessionFolder?.(session)
  } catch {
    primary = undefined
  }
  if (typeof primary !== 'string' || primary === '') primary = session?.header?.cwd
  await add(primary)
  for (const dir of rt.extraDirsOfSession?.(sessionId) ?? []) await add(dir)
  return roots
}

const resolveInRoot = async (rt, root, raw) => {
  const input = String(raw ?? '').trim()
  if (input === '') throw invalid('No folder named')
  if (/^[a-z][a-z0-9+.-]*:/i.test(input) && !/^[a-z]:[\\/]/i.test(input)) throw invalid('Give a workspace folder path, not a URL')
  const candidate = resolve(root, input)
  const real = await realPathOf(rt, candidate)
  if (!within(real, root)) throw refused('That path leaves the working folder')
  if (await rt.inData?.(real)) throw refused('That path is inside DeepSeek Harness or team data, which cannot be read here')
  return real
}

const resolveInAllowedRoots = async (rt, roots, raw) => {
  let firstError
  for (const root of roots) {
    try {
      return await resolveInRoot(rt, root, raw)
    } catch (error) {
      if (firstError === undefined) firstError = error
    }
  }
  throw firstError ?? refused('That path leaves the working folder')
}

const sessionOf = async (rt, sessionId) => {
  if (sessionId === undefined || sessionId === null || sessionId === '') return undefined
  if (typeof sessionId !== 'string') throw invalid('sessionId must be a string')
  let agent
  try {
    agent = await rt.resolveAgent?.(sessionId)
  } catch {
    agent = undefined
  }
  if (agent?.session === undefined) throw notFound('Unknown session')
  return agent.session
}

// The repository behind a request. Without a session the team workspace is the only
// folder it may come from; without a path it is the session's primary folder. A
// repository whose top level sits above an allowed root would expose history from
// outside it, so that is refused.
const repoOf = async (rt, body) => {
  const sessionId = body?.sessionId
  const session = await sessionOf(rt, sessionId)
  const roots = session === undefined
    ? [await canonicalDir(rt, rt.teamFolder?.() ?? rt.defaultTeamFolder?.())].filter(dir => dir !== undefined)
    : await allowedRootsOf(rt, session, sessionId)
  if (roots.length === 0) throw invalid('This conversation has no working folder here')
  const raw = typeof body?.path === 'string' ? body.path.trim() : ''
  const dir = raw === '' ? roots[0] : await resolveInAllowedRoots(rt, roots, raw)
  if (!(await stat(dir).then(info => info.isDirectory(), () => false))) throw invalid('That path is not a folder')
  const top = (await tryGit(dir, 'rev-parse', ['--show-toplevel']))?.trim()
  if (top === undefined || top === '') throw notFound('That folder is not a Git repository')
  const realTop = await canonicalDir(rt, top)
  if (realTop === undefined || !roots.some(root => within(realTop, root))) {
    throw refused('That repository reaches outside the working folder')
  }
  return realTop
}

const headOf = async (root) => {
  const [sha, short, branch] = await Promise.all([
    tryGit(root, 'rev-parse', ['--verify', '--quiet', 'HEAD']),
    tryGit(root, 'rev-parse', ['--short', 'HEAD']),
    tryGit(root, 'rev-parse', ['--abbrev-ref', 'HEAD']),
  ])
  const head = sha?.trim() ?? ''
  if (head === '') return { sha: '', short: '', branch: '' }
  return { sha: head, short: short?.trim() ?? '', branch: branch?.trim() ?? '' }
}

const lines = text => text.split('\n').filter(line => line !== '')
const names = text => lines(text).map(line => line.trim()).sort()

const parseStatus = (text) => {
  const entries = []
  for (const line of lines(text)) {
    if (line.length < 4) continue
    const rest = line.slice(3)
    const arrow = rest.lastIndexOf(' -> ')
    entries.push({ code: line.slice(0, 2), path: arrow === -1 ? rest : rest.slice(arrow + 4) })
  }
  return entries
}

const parseBranches = (text) => lines(text).map((line) => {
  const [refname, upstream = '', head = ''] = line.split('\t')
  return {
    name: refname.replace(/^refs\/heads\//, ''),
    upstream: upstream === '' ? null : upstream,
    current: head === '*',
  }
})

const parseRemotes = (text) => lines(text).map((line) => {
  const [name, short = ''] = line.split('\t')
  return { name, short }
})

// `--decorate=full` prints whole ref names, so a local branch is never confused with a
// remote-tracking ref that happens to share its short name.
const parseRefs = (decoration) => {
  // git prints decorations in an order that differs between platforms and versions, so
  // each list is sorted: the panel and its tests can then rely on the answer.
  const refs = { head: false, branches: [], remotes: [], tags: [] }
  for (const entry of decoration.split(', ')) {
    if (entry === '') continue
    if (entry === 'HEAD') {
      refs.head = true
      continue
    }
    const pointsAtHead = entry.startsWith('HEAD -> ')
    const name = pointsAtHead ? entry.slice('HEAD -> '.length) : entry
    if (pointsAtHead) refs.head = true
    if (name.startsWith('refs/heads/')) refs.branches.push(name.slice('refs/heads/'.length))
    else if (name.startsWith('refs/remotes/')) refs.remotes.push(name.slice('refs/remotes/'.length))
    else if (name.startsWith('tag: ')) refs.tags.push(name.slice('tag: '.length).replace(/^refs\/tags\//, ''))
  }
  refs.branches.sort()
  refs.remotes.sort()
  refs.tags.sort()
  return refs
}

const parseCommits = (text) => {
  const commits = []
  for (const record of text.split('\x1e')) {
    const row = record.replace(/^\n+/, '')
    if (row === '') continue
    const [sha, short, parents, authorName, authorEmail, date, subject, decoration = ''] = row.split('\x1f')
    commits.push({
      sha,
      short,
      parents: parents === '' ? [] : parents.split(' '),
      authorName,
      authorEmail,
      date,
      subject,
      refs: parseRefs(decoration),
    })
  }
  return commits
}

const parseNumstat = (text) => {
  const files = []
  for (const line of lines(text)) {
    const [added, deleted, ...rest] = line.split('\t')
    const filePath = rest.join('\t')
    if (filePath === '') continue
    const binary = added === '-' || deleted === '-'
    files.push({ path: filePath, added: binary ? null : Number(added), deleted: binary ? null : Number(deleted), binary })
  }
  return files
}

const bodyOf = (raw, subject) => {
  const text = String(raw ?? '').replace(/\s+$/, '')
  if (text === '') return ''
  const rows = text.split('\n')
  const rest = rows[0] === subject ? rows.slice(1) : rows
  return rest.join('\n').replace(/^\n+/, '').replace(/\s+$/, '')
}

const checkRef = (value) => {
  if (value === undefined || value === null || value === '') return 'all'
  if (typeof value !== 'string') throw invalid('ref must be a string')
  const ref = value.trim()
  if (!REF_RE.test(ref) || ref.includes('..')) throw invalid('That ref name is not allowed')
  return ref
}

const checkLimit = (value) => {
  if (value === undefined || value === null) return LIMIT_DEFAULT
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid('limit must be a number')
  return Math.max(1, Math.min(LIMIT_MAX, Math.trunc(value)))
}

const checkOffset = (value) => {
  if (value === undefined || value === null) return 0
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw invalid('offset must be 0 or more')
  return Math.trunc(value)
}

const checkFilter = (value, name) => {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw invalid(`${name} must be a string`)
  return value.slice(0, FILTER_MAX)
}

const checkSha = (value) => {
  if (typeof value !== 'string' || !SHA_RE.test(value)) throw invalid('sha must be 4 to 64 hexadecimal characters')
  return value
}

async function gitRepo(rt, body) {
  const root = await repoOf(rt, body)
  const [head, count, branchText, remoteText, tagText, statusText] = await Promise.all([
    headOf(root),
    runGit(root, 'rev-list', ['--all', '--count'], 'medium'),
    runGit(root, 'for-each-ref', [`--format=${BRANCH_FORMAT}`, 'refs/heads']),
    runGit(root, 'for-each-ref', [`--format=${REMOTE_FORMAT}`, 'refs/remotes']),
    runGit(root, 'tag', ['--list']),
    runGit(root, 'status', ['--porcelain']),
  ])
  const branches = parseBranches(branchText)
  const remotes = parseRemotes(remoteText)
  const tags = names(tagText)
  const changed = parseStatus(statusText)
  return {
    root,
    head,
    counts: {
      commits: Number(count.trim()) || 0,
      branches: branches.length,
      remotes: remotes.length,
      tags: tags.length,
      changed: changed.length,
    },
    branches,
    remotes,
    tags,
    status: { clean: changed.length === 0, entries: changed.slice(0, STATUS_ENTRY_MAX) },
  }
}

async function gitLog(rt, body) {
  const ref = checkRef(body?.ref)
  const limit = checkLimit(body?.limit)
  const offset = checkOffset(body?.offset)
  const q = checkFilter(body?.q, 'q')
  const author = checkFilter(body?.author, 'author')
  const root = await repoOf(rt, body)
  const args = ['--topo-order', '--decorate=full', `--max-count=${limit + 1}`, `--skip=${offset}`, `--format=${LOG_FORMAT}`]
  if (q !== undefined || author !== undefined) args.push('--fixed-strings')
  if (q !== undefined) args.push('-i', `--grep=${q}`)
  if (author !== undefined) args.push(`--author=${author}`)
  args.push(ref === 'all' ? '--all' : ref, '--')
  const rows = parseCommits(await runGit(root, 'log', args, 'medium'))
  const hasMore = rows.length > limit
  return { root, ref, limit, offset, hasMore, commits: hasMore ? rows.slice(0, limit) : rows }
}

async function gitCommit(rt, body) {
  const sha = checkSha(body?.sha)
  const root = await repoOf(rt, body)
  const verified = (await tryGit(root, 'rev-parse', ['--verify', '--quiet', `${sha}^{commit}`]))?.trim()
  if (verified === undefined || verified === '') throw notFound('Unknown commit')
  const [meta, numstat, branchText, tagText] = await Promise.all([
    runGit(root, 'show', ['-s', `--format=${COMMIT_FORMAT}`, verified, '--'], 'heavy'),
    runGit(root, 'show', ['--numstat', '--format=', verified, '--'], 'heavy'),
    runGit(root, 'branch', ['--format=%(refname:short)', '--contains', verified]),
    runGit(root, 'tag', ['--contains', verified]),
  ])
  const [
    fullSha, short, parents, authorName, authorEmail, authorDate,
    committerName, committerEmail, committerDate, subject, rawBody,
  ] = meta.split('\x1f')
  const files = parseNumstat(numstat)
  return {
    sha: fullSha,
    short,
    parents: parents === '' ? [] : parents.split(' '),
    authorName,
    authorEmail,
    authorDate,
    committerName,
    committerEmail,
    committerDate,
    subject,
    body: bodyOf(rawBody, subject),
    files,
    stats: {
      files: files.length,
      insertions: files.reduce((sum, file) => sum + (file.added ?? 0), 0),
      deletions: files.reduce((sum, file) => sum + (file.deleted ?? 0), 0),
    },
    branches: names(branchText),
    tags: names(tagText),
  }
}

export function gitRoutes(rt) {
  const route = handler => ({
    readOnly: true,
    handler: async ({ body }) => {
      await rt.load?.()
      return await handler(body ?? {})
    },
  })
  return {
    'git-repo': route(body => gitRepo(rt, body)),
    'git-log': route(body => gitLog(rt, body)),
    'git-commit': route(body => gitCommit(rt, body)),
  }
}
