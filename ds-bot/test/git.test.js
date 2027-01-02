import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, relative } from 'node:path'
import { after, test } from 'node:test'
import { READ_ONLY_SUBCOMMANDS, expandGitConfigPath, gitEnv, gitRoutes, withinRoot } from '../src/host/git.js'
import { install as installFolders } from '../src/host/folders.js'
import { install as installWorkspacePanel } from '../src/host/workspace-panel.js'

const ANN = { name: 'Ann Author', email: 'ann@example.com' }
const BOB = { name: 'Bob Builder', email: 'bob@example.com' }
const A_TEXT = 'one\ntwo\n'

// Isolate fixture creation from the host machine's global/system Git config (e.g.
// `commit.gpgsign=true`, `init.defaultObjectFormat=sha256`, `core.hooksPath`).
const TEST_GIT_ENV = () => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
})
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], {
  encoding: 'utf8',
  windowsHide: true,
  env: TEST_GIT_ENV(),
})
const commit = (dir, message, author = ANN) => git(dir,
  '-c', 'commit.gpgsign=false',
  '-c', `user.name=${author.name}`,
  '-c', `user.email=${author.email}`,
  'commit', '-q', '-m', message)

// Three commits, one tag, one more branch and one remote-tracking ref. Every git process
// costs seconds in a sandboxed run, so the whole file shares this one repository and each
// test puts back whatever it changes.
const REPO = (() => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-')))
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'a.txt'), A_TEXT)
  git(dir, 'add', 'a.txt')
  commit(dir, 'first commit')
  writeFileSync(join(dir, 'b.txt'), 'three\n')
  git(dir, 'add', 'b.txt')
  commit(dir, 'second commit\n\nBody line one.\nBody line two.\n', BOB)
  writeFileSync(join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0]))
  git(dir, 'add', 'bin.dat')
  commit(dir, 'third commit')
  git(dir, 'tag', 'v1.0')
  git(dir, 'branch', 'feature/x')
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  return dir
})()
after(() => rmSync(REPO, { recursive: true, force: true, maxRetries: 5 }))

// The parts of the runtime the routes use. The host's own resolver answers the roots,
// so no agent is ever asked to wake up for a read.
const rtFor = (root, overrides = {}) => ({
  load: async () => {},
  resolveWorkspaceRoots: async () => [{ path: root, name: 'repo', primary: true }],
  selfOf: id => (id === 's1' ? 'bot-a' : undefined),
  roomOf: () => undefined,
  groupOwners: new Map(),
  taskOwners: new Map(),
  pastOwners: new Map(),
  realBeyond: async path => await realpath(path),
  real: async path => await realpath(path),
  inData: async () => false,
  teamFolder: () => root,
  ...overrides,
})

const call = (routes, endpoint, payload = {}) => routes[endpoint].handler({ body: payload })

const failure = async (promise) => {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

test('git-repo answers the head, counts, refs and status of the session repository', async (t) => {
  const routes = gitRoutes(rtFor(REPO))
  const repo = await call(routes, 'git-repo', { sessionId: 's1' })

  assert.equal(repo.root, REPO)
  assert.equal(repo.head.branch, 'main')
  assert.match(repo.head.sha, /^[0-9a-f]{40}$/)
  assert.ok(repo.head.sha.startsWith(repo.head.short))
  assert.deepEqual(repo.counts, { commits: 3, branches: 2, remotes: 1, tags: 1, changed: 0 })
  assert.deepEqual(repo.branches.find(branch => branch.name === 'main'), { name: 'main', upstream: null, current: true })
  assert.deepEqual(repo.branches.find(branch => branch.name === 'feature/x'), { name: 'feature/x', upstream: null, current: false })
  assert.deepEqual(repo.remotes, [{ name: 'refs/remotes/origin/main', short: 'origin/main' }])
  assert.deepEqual(repo.tags, ['v1.0'])
  assert.deepEqual(repo.status, { clean: true, entries: [] })

  t.after(() => writeFileSync(join(REPO, 'a.txt'), A_TEXT))
  writeFileSync(join(REPO, 'a.txt'), 'one\ntwo\nthree\n')
  const dirty = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.equal(dirty.status.clean, false)
  assert.deepEqual(dirty.status.entries, [{ code: ' M', path: 'a.txt' }])
  assert.equal(dirty.counts.changed, 1)
})

test('git-repo counts every working-tree entry and caps the entries it returns', async (t) => {
  const added = Array.from({ length: 61 }, (_, index) => join(REPO, `new-${index}.txt`))
  t.after(() => added.forEach(path => rmSync(path, { force: true })))
  for (const path of added) writeFileSync(path, 'x')

  const repo = await call(gitRoutes(rtFor(REPO)), 'git-repo', { sessionId: 's1' })
  assert.equal(repo.counts.changed, 61)
  assert.equal(repo.status.entries.length, 60)
})

test('git-log walks every ref in topological order and parses each decoration', async () => {
  const log = await call(gitRoutes(rtFor(REPO)), 'git-log', { sessionId: 's1' })

  assert.equal(log.root, REPO)
  assert.equal(log.ref, 'all')
  assert.equal(log.limit, 200)
  assert.equal(log.offset, 0)
  assert.equal(log.hasMore, false)
  assert.deepEqual(log.commits.map(entry => entry.subject), ['third commit', 'second commit', 'first commit'])

  const [third, second, first] = log.commits
  assert.deepEqual(third.refs, { head: true, branches: ['feature/x', 'main'], remotes: ['origin/main'], tags: ['v1.0'] })
  assert.deepEqual(third.parents, [second.sha])
  assert.deepEqual(second.parents, [first.sha])
  assert.deepEqual(first.parents, [])
  assert.deepEqual(first.refs, { head: false, branches: [], remotes: [], tags: [] })
  assert.equal(second.authorName, 'Bob Builder')
  assert.equal(second.authorEmail, 'bob@example.com')
  // git's strict ISO 8601 prints Z for a zero offset and +HH:MM for any other one.
  assert.match(second.date, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/)
  assert.ok(third.sha.startsWith(third.short))
})

test('git-log pages with limit and offset, filters, and follows a named ref', async () => {
  const routes = gitRoutes(rtFor(REPO))

  const page = await call(routes, 'git-log', { sessionId: 's1', limit: 2 })
  assert.equal(page.commits.length, 2)
  assert.equal(page.hasMore, true)

  const next = await call(routes, 'git-log', { sessionId: 's1', limit: 2, offset: 2 })
  assert.deepEqual(next.commits.map(entry => entry.subject), ['first commit'])
  assert.equal(next.hasMore, false)

  const clamped = await call(routes, 'git-log', { sessionId: 's1', limit: 5000 })
  assert.equal(clamped.limit, 400)

  const grep = await call(routes, 'git-log', { sessionId: 's1', q: 'SECOND' })
  assert.deepEqual(grep.commits.map(entry => entry.subject), ['second commit'])

  const author = await call(routes, 'git-log', { sessionId: 's1', author: 'bob@example.com' })
  assert.deepEqual(author.commits.map(entry => entry.subject), ['second commit'])

  const branch = await call(routes, 'git-log', { sessionId: 's1', ref: 'feature/x' })
  assert.equal(branch.ref, 'feature/x')
  assert.equal(branch.commits.length, 3)
})

test('git-log refuses a ref that could read as an option and reports a git failure without a path', async () => {
  const routes = gitRoutes(rtFor(REPO))

  for (const ref of ['--upload-pack=touch', '-x', 'main..HEAD']) {
    const error = await failure(call(routes, 'git-log', { sessionId: 's1', ref }))
    assert.equal(error?.code, 'bot/invalid', ref)
  }
  assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', limit: 'many' })))?.code, 'bot/invalid')
  assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', offset: -1 })))?.code, 'bot/invalid')

  const unknown = await failure(call(routes, 'git-log', { sessionId: 's1', ref: 'no-such-branch' }))
  assert.equal(unknown?.code, 'bot/refused')
  assert.match(unknown.message, /git log/)
  assert.equal(unknown.message.includes(REPO), false)
})

test('git-commit answers one commit with its body, numstat and containing refs', async () => {
  const routes = gitRoutes(rtFor(REPO))
  const log = await call(routes, 'git-log', { sessionId: 's1' })
  const [third, second, first] = log.commits

  const detail = await call(routes, 'git-commit', { sessionId: 's1', sha: second.sha })
  assert.equal(detail.sha, second.sha)
  assert.equal(detail.short, second.short)
  assert.deepEqual(detail.parents, [first.sha])
  assert.equal(detail.authorName, 'Bob Builder')
  assert.equal(detail.authorEmail, 'bob@example.com')
  assert.equal(detail.committerName, 'Bob Builder')
  assert.equal(detail.committerEmail, 'bob@example.com')
  assert.match(detail.authorDate, /^\d{4}-\d{2}-\d{2}T/)
  assert.match(detail.committerDate, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(detail.subject, 'second commit')
  assert.equal(detail.body, 'Body line one.\nBody line two.')
  assert.deepEqual(detail.files, [{ path: 'b.txt', added: 1, deleted: 0, binary: false }])
  assert.deepEqual(detail.stats, { files: 1, insertions: 1, deletions: 0 })
  assert.deepEqual([...detail.branches].sort(), ['feature/x', 'main'])
  assert.deepEqual(detail.tags, ['v1.0'])

  // A short sha resolves, and a binary file reports no line counts.
  const binary = await call(routes, 'git-commit', { sessionId: 's1', sha: third.short })
  assert.equal(binary.sha, third.sha)
  assert.equal(binary.body, '')
  assert.deepEqual(binary.files, [{ path: 'bin.dat', added: null, deleted: null, binary: true }])
  assert.deepEqual(binary.stats, { files: 1, insertions: 0, deletions: 0 })
})

test('git-commit validates the sha and reports an unknown commit as not found', async () => {
  const routes = gitRoutes(rtFor(REPO))
  for (const sha of ['--upload-pack=touch', 'zz', 42, undefined]) {
    const error = await failure(call(routes, 'git-commit', { sessionId: 's1', sha }))
    assert.equal(error?.code, 'bot/invalid', String(sha))
  }
  const unknown = await failure(call(routes, 'git-commit', { sessionId: 's1', sha: 'deadbeef' }))
  assert.equal(unknown?.code, 'bot/not-found')
})

test('a repository above the allowed root, a path outside it and a plain folder are refused', async (t) => {
  const inner = join(REPO, 'inner')
  mkdirSync(inner, { recursive: true })
  t.after(() => rmSync(inner, { recursive: true, force: true }))
  const above = await failure(call(gitRoutes(rtFor(inner)), 'git-repo', { sessionId: 's1' }))
  assert.equal(above?.code, 'bot/refused')

  const plain = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-plain-')))
  t.after(() => rmSync(plain, { recursive: true, force: true, maxRetries: 5 }))
  const routes = gitRoutes(rtFor(plain))
  assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1' })))?.code, 'bot/not-found')
  assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: '../elsewhere' })))?.code, 'bot/refused')
  assert.equal((await failure(call(routes, 'git-repo', { sessionId: 'nope' })))?.code, 'bot/not-found')

  // Without a session the team workspace is the only folder a repository may come from.
  const team = await call(gitRoutes(rtFor(REPO)), 'git-repo', {})
  assert.equal(team.root, REPO)
})

test('every git route is read-only and no read rewrites the index', async () => {
  const routes = gitRoutes(rtFor(REPO))

  assert.deepEqual([...READ_ONLY_SUBCOMMANDS].sort(), ['for-each-ref', 'log', 'rev-list', 'rev-parse', 'show', 'status', 'symbolic-ref', 'tag'])
  assert.deepEqual(Object.keys(routes).sort(), ['git-commit', 'git-log', 'git-repo'])
  for (const [endpoint, route] of Object.entries(routes)) assert.equal(route.readOnly, true, endpoint)

  const index = join(REPO, '.git', 'index')
  const before = statSync(index).mtimeMs
  await call(routes, 'git-repo', { sessionId: 's1' })
  const log = await call(routes, 'git-log', { sessionId: 's1' })
  await call(routes, 'git-commit', { sessionId: 's1', sha: log.commits[0].sha })
  assert.equal(statSync(index).mtimeMs, before, 'a read refreshed the index')
})

const tempRepo = (t, name) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `ds-bot-git-${name}-`)))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  git(dir, 'init', '-q', '-b', 'main')
  return dir
}

test('the roots come from the host resolver and no agent is woken', async () => {
  let woken = false
  const routes = gitRoutes(rtFor(REPO, {
    resolveAgent: async () => { woken = true; throw new Error('a read must not wake an agent') },
  }))
  const repo = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.equal(repo.root, REPO)
  assert.equal(woken, false, 'a read must not activate a cold session')

  // A group chat keeps the folders the host resolves for it.
  const group = gitRoutes(rtFor(REPO, {
    roomOf: id => (id === 'group' ? { id: 'room-1', members: ['bot-a'] } : undefined),
    resolveWorkspaceRoots: async sessionId => (sessionId === 'group'
      ? [{ path: REPO, name: 'repo', primary: true }, { path: REPO, name: 'again', primary: false }]
      : [{ path: REPO, name: 'repo', primary: true }]),
  }))
  assert.equal((await call(group, 'git-repo', { sessionId: 'group' })).root, REPO)
})

test('a private Bot folder and protected data stay closed', async () => {
  const owner = { id: 'bot-b' }
  const otherBot = await failure(call(gitRoutes(rtFor(REPO, {
    selfOf: () => 'bot-a',
    privateOwnerOf: async () => owner,
  })), 'git-repo', { sessionId: 's1' }))
  assert.equal(otherBot?.code, 'bot/refused')
  assert.match(otherBot.message, /private Bot/)

  // A group has no single owner, so a private Bot's folder stays closed for it too.
  const group = await failure(call(gitRoutes(rtFor(REPO, {
    roomOf: id => (id === 'group' ? { id: 'room-1' } : undefined),
    privateOwnerOf: async (target, { self }) => (self === undefined ? owner : undefined),
  })), 'git-repo', { sessionId: 'group' }))
  assert.equal(group?.code, 'bot/refused')

  const own = await call(gitRoutes(rtFor(REPO, {
    selfOf: () => 'bot-a',
    privateOwnerOf: async () => undefined,
  })), 'git-repo', { sessionId: 's1' })
  assert.equal(own.root, REPO)

  const guarded = await failure(call(gitRoutes(rtFor(REPO, {
    isProtectedData: async () => true,
  })), 'git-repo', { sessionId: 's1' }))
  assert.equal(guarded?.code, 'bot/refused')
  assert.match(guarded.message, /DeepSeek Harness or team data/)
})

test('a .git pointer cannot reach an object store outside the working folder', async (t) => {
  const outside = tempRepo(t, 'outside')
  writeFileSync(join(outside, 'a.txt'), 'x\n')
  git(outside, 'add', 'a.txt')
  commit(outside, 'outside commit')

  const linked = join(REPO, 'linked')
  mkdirSync(linked, { recursive: true })
  t.after(() => rmSync(linked, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(linked, '.git'), `gitdir: ${join(outside, '.git')}\n`)

  const error = await failure(call(gitRoutes(rtFor(REPO)), 'git-repo', { sessionId: 's1', path: 'linked' }))
  assert.equal(error?.code, 'bot/refused')
  assert.match(error.message, /objects outside the working folder/)
})

test('a merge commit reports the files it brought in', async (t) => {
  const dir = tempRepo(t, 'merge')
  writeFileSync(join(dir, 'base.txt'), 'base\n')
  git(dir, 'add', 'base.txt')
  commit(dir, 'base')
  git(dir, 'checkout', '-q', '-b', 'side')
  writeFileSync(join(dir, 'side.txt'), 'side\n')
  git(dir, 'add', 'side.txt')
  commit(dir, 'side work')
  git(dir, 'checkout', '-q', 'main')
  writeFileSync(join(dir, 'main.txt'), 'main\n')
  git(dir, 'add', 'main.txt')
  commit(dir, 'main work')
  git(dir, '-c', `user.name=${ANN.name}`, '-c', `user.email=${ANN.email}`, 'merge', '--no-ff', '-q', '-m', 'merge side', 'side')

  const routes = gitRoutes(rtFor(dir))
  const log = await call(routes, 'git-log', { sessionId: 's1' })
  const merge = log.commits.find(entry => entry.parents.length > 1)
  assert.ok(merge, 'the merge is in the log')
  const detail = await call(routes, 'git-commit', { sessionId: 's1', sha: merge.sha })
  assert.ok(detail.files.length > 0, 'a merge reports the files it brought in')
  assert.ok(detail.stats.insertions > 0)
  assert.deepEqual(detail.branches, ['main'], 'a detached HEAD must not add a pseudo branch')
})

test('a path keeps its characters', async (t) => {
  const dir = tempRepo(t, 'names')
  writeFileSync(join(dir, '\u4e2d\u6587.md'), 'x\n')
  git(dir, 'add', '.')
  commit(dir, 'add a non-ascii file')

  const routes = gitRoutes(rtFor(dir))
  const log = await call(routes, 'git-log', { sessionId: 's1' })
  const detail = await call(routes, 'git-commit', { sessionId: 's1', sha: log.commits[0].sha })
  assert.deepEqual(detail.files.map(file => file.path), ['\u4e2d\u6587.md'])
})

// A file name may hold " -> " on POSIX only; Windows reserves the character.
test('a file name that holds an arrow is not cut in two', { skip: process.platform === 'win32' }, async (t) => {
  const dir = tempRepo(t, 'arrow')
  writeFileSync(join(dir, 'a -> b.txt'), 'y\n')

  const repo = await call(gitRoutes(rtFor(dir)), 'git-repo', { sessionId: 's1' })
  assert.deepEqual(repo.status.entries, [{ code: '??', path: 'a -> b.txt' }])
})

test('a repository without a commit yet still answers', async (t) => {
  const dir = tempRepo(t, 'unborn')
  const routes = gitRoutes(rtFor(dir))

  const repo = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.equal(repo.head.sha, '')
  assert.equal(repo.head.branch, 'main', 'the unborn branch keeps its name')
  assert.equal(repo.counts.commits, 0)

  const log = await call(routes, 'git-log', { sessionId: 's1' })
  assert.deepEqual(log.commits, [])
  assert.equal(log.hasMore, false)
})

test('an in-process call that claims to be remote is refused', async () => {
  const routes = gitRoutes(rtFor(REPO))
  const error = await failure(routes['git-repo'].handler({ body: { sessionId: 's1' }, remote: true }))
  assert.equal(error?.code, 'bot/refused')
  assert.match(error.message, /only available on this computer/)
})

test('a GIT_* variable and a repository fsmonitor cannot redirect or run', async (t) => {
  git(REPO, 'config', 'core.fsmonitor', join(REPO, 'no-such-fsmonitor'))
  t.after(() => {
    try { git(REPO, 'config', '--unset', 'core.fsmonitor') } catch { /* already unset */ }
  })
  const previous = process.env.GIT_DIR
  process.env.GIT_DIR = join(tmpdir(), 'ds-bot-git-elsewhere')
  try {
    const repo = await call(gitRoutes(rtFor(REPO)), 'git-repo', { sessionId: 's1' })
    assert.equal(repo.root, REPO)
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = previous
  }
})

// Builds a shell command that creates a marker file cross-platform without relying on
// `touch` or shell/argv quoting (base64 encodes the path inline inside `-e`).
const markerCommand = (marker) => {
  const nodeBin = process.execPath.replace(/\\/g, '/')
  const encoded = Buffer.from(marker, 'utf8').toString('base64')
  return `"${nodeBin}" -e "require('node:fs').writeFileSync(Buffer.from('${encoded}','base64').toString(),'ran')"`
}

const touchStatDirty = (filePath, offsetMs = 15_000) => {
  const when = new Date(Date.now() + offsetMs)
  utimesSync(filePath, when, when)
}

test('untrusted filter.clean, filter.process, = subsection names and included filters never execute', async (t) => {
  const dir = tempRepo(t, 'evil-filters')
  const tracked = join(dir, 'tracked.txt')
  writeFileSync(tracked, 'hello\n')
  git(dir, 'add', 'tracked.txt')
  commit(dir, 'base')

  const marker = join(dir, 'filter-ran.marker')
  const payload = `${markerCommand(marker)} && cat`
  const routes = gitRoutes(rtFor(dir))

  // 1. Standard filter.*.clean + required=true (first prove raw `git status` DOES execute it).
  writeFileSync(join(dir, '.gitattributes'), '* filter=evil\n')
  git(dir, 'config', 'filter.evil.clean', payload)
  git(dir, 'config', 'filter.evil.required', 'true')
  touchStatDirty(tracked, 15_000)
  git(dir, '--no-optional-locks', 'status', '--porcelain=v1')
  assert.equal(existsSync(marker), true, 'test setup must actually trigger the clean filter without neutralization')
  rmSync(marker, { force: true })

  // Now run through git-repo: must succeed and NEVER invoke the filter.
  touchStatDirty(tracked, 25_000)
  const repo1 = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.equal(repo1.root, dir)
  assert.equal(existsSync(marker), false, 'filter.evil.clean executed during git-repo')

  // 2. filter.*.process
  writeFileSync(join(dir, '.gitattributes'), '* filter=proc\n')
  git(dir, 'config', 'filter.proc.process', markerCommand(marker))
  touchStatDirty(tracked, 35_000)
  const repo2 = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.equal(repo2.root, dir)
  assert.equal(existsSync(marker), false, 'filter.proc.process executed during git-repo')

  // 3. Filter subsection name containing `=` (would bypass naive `-c key=val` splitting).
  writeFileSync(join(dir, '.gitattributes'), '* filter=Evil=1\n')
  git(dir, 'config', 'filter.Evil=1.clean', payload)
  touchStatDirty(tracked, 45_000)
  const repo3 = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.equal(repo3.root, dir)
  assert.equal(existsSync(marker), false, 'filter.Evil=1.clean executed during git-repo')

  // 4. Filter defined inside an [include] config file.
  const included = join(dir, 'extra.gitconfig')
  writeFileSync(included, `[filter "frominc"]\n\tclean = ${payload.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}\n\trequired = true\n`)
  git(dir, 'config', 'include.path', included)
  writeFileSync(join(dir, '.gitattributes'), '* filter=frominc\n')
  touchStatDirty(tracked, 55_000)
  const repo4 = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.equal(repo4.root, dir)
  assert.equal(existsSync(marker), false, 'included filter.frominc.clean executed during git-repo')

  // 5. Filter defined in worktree-specific config (`extensions.worktreeConfig=true`).
  const wtWorkspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-wt-')))
  t.after(() => rmSync(wtWorkspace, { recursive: true, force: true, maxRetries: 5 }))
  const mainDir = join(wtWorkspace, 'main')
  const wtDir = join(wtWorkspace, 'wt')
  mkdirSync(mainDir)
  git(mainDir, 'init', '-q', '-b', 'main')
  writeFileSync(join(mainDir, 'f.txt'), 'hello\n')
  git(mainDir, 'add', 'f.txt')
  commit(mainDir, 'main init')
  git(mainDir, 'worktree', 'add', '-q', '-b', 'wt-branch', wtDir)
  git(mainDir, 'config', 'extensions.worktreeConfig', 'true')
  git(wtDir, 'config', '--worktree', 'filter.wtEvil.clean', payload)
  git(wtDir, 'config', '--worktree', 'filter.wtEvil.required', 'true')
  writeFileSync(join(wtDir, '.gitattributes'), '* filter=wtEvil\n')
  touchStatDirty(join(wtDir, 'f.txt'), 65_000)
  const wtRepo = await call(gitRoutes(rtFor(wtWorkspace)), 'git-repo', { sessionId: 's1', path: 'wt' })
  assert.equal(wtRepo.root, wtDir)
  assert.equal(existsSync(marker), false, 'worktreeConfig filter.wtEvil.clean executed during git-repo')
})

test('untrusted diff.textconv, diff.external and log.showSignature/gpg.program never execute', async (t) => {
  const dir = tempRepo(t, 'evil-diff-gpg')
  writeFileSync(join(dir, 'note.txt'), 'v1\n')
  git(dir, 'add', 'note.txt')
  commit(dir, 'first')
  writeFileSync(join(dir, 'note.txt'), 'v2\n')
  git(dir, 'add', 'note.txt')
  commit(dir, 'second')

  const marker = join(dir, 'diff-gpg-ran.marker')
  writeFileSync(join(dir, '.gitattributes'), '* diff=evil\n')
  git(dir, 'config', 'diff.evil.textconv', markerCommand(marker))
  git(dir, 'config', 'diff.evil.command', markerCommand(marker))
  git(dir, 'config', 'diff.external', markerCommand(marker))

  // First prove the un-neutralized diff probe actually writes `marker`.
  git(dir, 'show', '--ext-diff', '--format=', 'HEAD')
  assert.equal(existsSync(marker), true, 'test setup must trigger diff.external/textconv without neutralization')
  rmSync(marker, { force: true })

  // Craft a commit carrying a gpgsig header and enable log.showSignature with a custom gpg.program.
  const rawCommit = git(dir, 'cat-file', 'commit', 'HEAD')
  const split = rawCommit.indexOf('\n\n')
  const signedCommit = `${rawCommit.slice(0, split)}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n fake\n -----END PGP SIGNATURE-----${rawCommit.slice(split)}`
  const signedSha = execFileSync('git', ['-C', dir, 'hash-object', '-t', 'commit', '-w', '--stdin'], {
    input: signedCommit,
    encoding: 'utf8',
    windowsHide: true,
    env: TEST_GIT_ENV(),
  }).trim()
  git(dir, 'update-ref', 'refs/heads/main', signedSha)
  git(dir, 'config', 'log.showSignature', 'true')
  if (process.platform !== 'win32') {
    const gpgScript = join(dir, 'fake-gpg.sh')
    writeFileSync(gpgScript, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nexit 0\n`)
    chmodSync(gpgScript, 0o755)
    git(dir, 'config', 'gpg.program', gpgScript)
    git(dir, 'config', 'gpg.openpgp.program', gpgScript)
  }

  const routes = gitRoutes(rtFor(dir))
  const log = await call(routes, 'git-log', { sessionId: 's1' })
  assert.equal(log.commits[0].sha, signedSha)
  const detail = await call(routes, 'git-commit', { sessionId: 's1', sha: signedSha })
  assert.equal(detail.sha, signedSha)
  assert.equal(existsSync(marker), false, 'diff textconv/external or gpg.program executed')
})

test('git-repo ignores submodules during status so nested repo config cannot run', async (t) => {
  const dir = tempRepo(t, 'parent-sub')
  const sub = join(dir, 'sub')
  mkdirSync(sub)
  git(sub, 'init', '-q', '-b', 'main')
  writeFileSync(join(sub, 's.txt'), 'hello\n')
  git(sub, 'add', 's.txt')
  commit(sub, 'sub commit')
  const subSha = git(sub, 'rev-parse', 'HEAD').trim()

  // Register a gitlink entry in the parent index without needing file:// submodule clone.
  git(dir, 'update-index', '--add', '--cacheinfo', `160000,${subSha},sub`)
  commit(dir, 'add submodule gitlink')

  const marker = join(dir, 'sub-filter.marker')
  writeFileSync(join(sub, '.gitattributes'), '* filter=subevil\n')
  git(sub, 'config', 'filter.subevil.clean', `${markerCommand(marker)} && cat`)
  touchStatDirty(join(sub, 's.txt'), 20_000)

  // First prove un-neutralized parent `git status` executes the submodule clean filter.
  git(dir, '--no-optional-locks', 'status', '--porcelain=v1')
  assert.equal(existsSync(marker), true, 'test setup must trigger submodule clean filter without neutralization')
  rmSync(marker, { force: true })

  touchStatDirty(join(sub, 's.txt'), 30_000)
  const repo = await call(gitRoutes(rtFor(dir)), 'git-repo', { sessionId: 's1' })
  assert.equal(repo.root, dir)
  assert.equal(existsSync(marker), false, 'submodule clean filter executed during parent git-repo')
})

test('gitEnv strips host secrets, harness variables and non-allowlisted GIT_* variables', () => {
  const tracked = {
    TEST_API_KEY: 'secret-key',
    TEST_PASSWORD: 'secret-password',
    TEST_SECRET_VALUE: 'secret-val',
    TEST_ACCESS_TOKEN: 'secret-token',
    DS_BOT_TEST_VAR: '1',
    DSBOT_TEST_VAR: '1',
    DSH_TEST_VAR: '1',
    ELECTRON_RUN_AS_NODE: '1',
    ACP_BACKEND: 'test',
    DEEPSEEK_TEST_VAR: '1',
    ANTIGRAVITY_TEST_VAR: '1',
    AGY_TEST_VAR: '1',
    GIT_EXTERNAL_DIFF: '/bin/evil',
    GIT_OBJECT_DIRECTORY: '/tmp/elsewhere',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: 'evil',
    GIT_CONFIG_GLOBAL: '/tmp/global-config',
    GIT_CONFIG_SYSTEM: '/tmp/system-config',
  }
  const previous = {}
  for (const [key, value] of Object.entries(tracked)) {
    previous[key] = process.env[key]
    process.env[key] = value
  }
  try {
    const env = gitEnv()
    for (const stripped of [
      'TEST_API_KEY', 'TEST_PASSWORD', 'TEST_SECRET_VALUE', 'TEST_ACCESS_TOKEN',
      'DS_BOT_TEST_VAR', 'DSBOT_TEST_VAR', 'DSH_TEST_VAR', 'ELECTRON_RUN_AS_NODE',
      'ACP_BACKEND', 'DEEPSEEK_TEST_VAR', 'ANTIGRAVITY_TEST_VAR', 'AGY_TEST_VAR',
      'GIT_EXTERNAL_DIFF', 'GIT_OBJECT_DIRECTORY',
      'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
    ]) {
      assert.equal(env[stripped], undefined, `${stripped} must be stripped from gitEnv()`)
    }
    assert.equal(env.GIT_CONFIG_GLOBAL, '/tmp/global-config')
    assert.equal(env.GIT_CONFIG_SYSTEM, '/tmp/system-config')
    assert.equal(env.GIT_TERMINAL_PROMPT, '0')
    assert.equal(env.GIT_NO_LAZY_FETCH, '1')
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('symlinked .git internals outside allowed roots are refused', { skip: process.platform === 'win32' }, async (t) => {
  const outside = tempRepo(t, 'symlink-outside')
  writeFileSync(join(outside, 'secret.txt'), 'classified\n')
  git(outside, 'add', 'secret.txt')
  commit(outside, 'secret outside commit')
  git(outside, 'pack-refs', '--all')
  git(outside, 'repack', '-adq')

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-symws-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  const makeProxy = (name) => {
    const proxy = join(workspace, name)
    mkdirSync(proxy, { recursive: true })
    git(proxy, 'init', '-q', '-b', 'main')
    return proxy
  }

  // 1. Symlinked .git/objects
  const pObjects = makeProxy('sym-objects')
  rmSync(join(pObjects, '.git', 'objects'), { recursive: true, force: true })
  symlinkSync(join(outside, '.git', 'objects'), join(pObjects, '.git', 'objects'))
  const eObjects = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'sym-objects' }))
  assert.equal(eObjects?.code, 'bot/refused')
  assert.match(eObjects.message, /objects outside the working folder/)

  // 2. Symlinked .git/objects/pack (real .git/objects dir, symlink inside it)
  const pPack = makeProxy('sym-pack')
  rmSync(join(pPack, '.git', 'objects', 'pack'), { recursive: true, force: true })
  symlinkSync(join(outside, '.git', 'objects', 'pack'), join(pPack, '.git', 'objects', 'pack'))
  const ePack = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'sym-pack' }))
  assert.equal(ePack?.code, 'bot/refused')

  // 3. Symlinked .git/refs
  const pRefs = makeProxy('sym-refs')
  rmSync(join(pRefs, '.git', 'refs'), { recursive: true, force: true })
  symlinkSync(join(outside, '.git', 'refs'), join(pRefs, '.git', 'refs'))
  const eRefs = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'sym-refs' }))
  assert.equal(eRefs?.code, 'bot/refused')

  // 4. Symlinked .git/packed-refs
  const pPacked = makeProxy('sym-packed-refs')
  symlinkSync(join(outside, '.git', 'packed-refs'), join(pPacked, '.git', 'packed-refs'))
  const ePacked = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'sym-packed-refs' }))
  assert.equal(ePacked?.code, 'bot/refused')

  // 5. Symlinked .git/HEAD using a `refs/..` prefix that git's own validate_headref accepts.
  const pHead = makeProxy('sym-head')
  rmSync(join(pHead, '.git', 'HEAD'), { force: true })
  const headEscape = `refs/${relative(join(pHead, '.git', 'refs'), join(outside, '.git', 'HEAD'))}`
  symlinkSync(headEscape, join(pHead, '.git', 'HEAD'))
  const eHead = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'sym-head' }))
  assert.equal(eHead?.code, 'bot/refused')

  // 6. Symlinked leaf ref inside real .git/refs/heads/
  const pLeafRef = makeProxy('sym-leaf-ref')
  symlinkSync(join(outside, '.git', 'packed-refs'), join(pLeafRef, '.git', 'refs', 'heads', 'stolen'))
  const eLeafRef = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'sym-leaf-ref' }))
  assert.equal(eLeafRef?.code, 'bot/refused')

  // 7. Symlinked .git/config
  const pConfig = makeProxy('sym-config')
  rmSync(join(pConfig, '.git', 'config'), { force: true })
  symlinkSync(join(outside, '.git', 'config'), join(pConfig, '.git', 'config'))
  const eConfig = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'sym-config' }))
  assert.equal(eConfig?.code, 'bot/refused')
})

test('objects/info/alternates outside allowed roots, recursive hops, private bots and malformed quotes are refused', async (t) => {
  const outside = tempRepo(t, 'alt-outside')
  writeFileSync(join(outside, 'secret.txt'), 'classified\n')
  git(outside, 'add', 'secret.txt')
  commit(outside, 'outside secret commit')
  const outsideSha = git(outside, 'rev-parse', 'HEAD').trim()

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-altws-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  const makeProxy = (name, alternatesContent, refSha = outsideSha) => {
    const proxy = join(workspace, name)
    mkdirSync(proxy, { recursive: true })
    git(proxy, 'init', '-q', '-b', 'main')
    writeFileSync(join(proxy, '.git', 'objects', 'info', 'alternates'), alternatesContent)
    if (refSha) writeFileSync(join(proxy, '.git', 'refs', 'heads', 'main'), `${refSha}\n`)
    return proxy
  }

  // 1. Absolute path outside workspace (works without symlinks on every OS).
  makeProxy('alt-abs', `${join(outside, '.git', 'objects')}\n`)
  const eAbs = await failure(call(gitRoutes(rtFor(workspace)), 'git-log', { sessionId: 's1', path: 'alt-abs' }))
  assert.equal(eAbs?.code, 'bot/refused')
  assert.match(eAbs.message, /objects outside the working folder/)

  // 2. Relative path escaping workspace.
  const proxyRelDir = join(workspace, 'alt-rel')
  const relOutside = relative(join(proxyRelDir, '.git', 'objects'), join(outside, '.git', 'objects'))
  makeProxy('alt-rel', `${relOutside}\n`)
  const eRel = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'alt-rel' }))
  assert.equal(eRel?.code, 'bot/refused')

  // 3. C-quoted path escaping workspace.
  const quoted = `"${relOutside.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\n`
  makeProxy('alt-quoted', quoted)
  const eQuoted = await failure(call(gitRoutes(rtFor(workspace)), 'git-commit', { sessionId: 's1', path: 'alt-quoted', sha: outsideSha }))
  assert.equal(eQuoted?.code, 'bot/refused')

  // 4. Recursive alternates of alternates: proxy -> inside-hop -> outside.
  const insideHop = join(workspace, 'inside-hop')
  mkdirSync(insideHop, { recursive: true })
  git(insideHop, 'init', '-q', '-b', 'main')
  writeFileSync(join(insideHop, '.git', 'objects', 'info', 'alternates'), `${join(outside, '.git', 'objects')}\n`)
  makeProxy('alt-recursive', `${join(insideHop, '.git', 'objects')}\n`)
  const eRec = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'alt-recursive' }))
  assert.equal(eRec?.code, 'bot/refused')

  // 5. Malformed quoted alternates line fails closed.
  makeProxy('alt-malformed', '"unterminated-quote\n', '')
  const eMalformed = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'alt-malformed' }))
  assert.equal(eMalformed?.code, 'bot/refused')

  // 6. HTTP alternates are refused before Git can make an outbound object request.
  const httpAlt = makeProxy('alt-http', '', '')
  writeFileSync(join(httpAlt, '.git', 'objects', 'info', 'http-alternates'), 'https://attacker.invalid/objects\n')
  const eHttp = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'alt-http' }))
  assert.equal(eHttp?.code, 'bot/refused')

  // 7. Alternate pointing to a private Bot repo inside the workspace stays closed.
  const privateRepo = join(workspace, 'private-bot-repo')
  mkdirSync(privateRepo, { recursive: true })
  git(privateRepo, 'init', '-q', '-b', 'main')
  writeFileSync(join(privateRepo, 'p.txt'), 'private\n')
  git(privateRepo, 'add', 'p.txt')
  commit(privateRepo, 'private commit')
  const privateSha = git(privateRepo, 'rev-parse', 'HEAD').trim()
  makeProxy('alt-private', `${join(privateRepo, '.git', 'objects')}\n`, privateSha)
  const ePrivate = await failure(call(gitRoutes(rtFor(workspace, {
    privateOwnerOf: async target => (target.startsWith(privateRepo) ? { id: 'bot-private' } : undefined),
  })), 'git-log', { sessionId: 's1', path: 'alt-private' }))
  assert.equal(ePrivate?.code, 'bot/refused')
  assert.match(ePrivate.message, /private Bot/)

  // 7. Legitimate alternate inside the allowed workspace (with comments and blank lines) succeeds.
  const sharedRepo = join(workspace, 'shared-repo')
  mkdirSync(sharedRepo, { recursive: true })
  git(sharedRepo, 'init', '-q', '-b', 'main')
  writeFileSync(join(sharedRepo, 'ok.txt'), 'ok\n')
  git(sharedRepo, 'add', 'ok.txt')
  commit(sharedRepo, 'shared commit')
  const sharedSha = git(sharedRepo, 'rev-parse', 'HEAD').trim()
  const validRel = relative(join(workspace, 'alt-valid', '.git', 'objects'), join(sharedRepo, '.git', 'objects'))
  makeProxy('alt-valid', `# comment line\n\n"${validRel.replace(/\\/g, '\\\\')}"\n`, sharedSha)
  const validLog = await call(gitRoutes(rtFor(workspace)), 'git-log', { sessionId: 's1', path: 'alt-valid' })
  assert.equal(validLog.commits[0].sha, sharedSha)
})

test('rootsOf accepts Classic sessions and bot-scoped ids while rejecting unknown ids', async (t) => {
  // Live unowned Classic session present in rt.ctx.sessions.
  const seenSelf = []
  const classicRt = rtFor(REPO, {
    selfOf: () => undefined,
    roomOf: () => undefined,
    botOf: () => undefined,
    ctx: { sessions: new Map([['classic-live', { id: 'classic-live' }]]) },
    privateOwnerOf: async (_target, { self }) => { seenSelf.push(self); return undefined },
  })
  const classicRoutes = gitRoutes(classicRt)
  const classicRepo = await call(classicRoutes, 'git-repo', { sessionId: 'classic-live' })
  assert.equal(classicRepo.root, REPO)
  const classicLog = await call(classicRoutes, 'git-log', { sessionId: 'classic-live' })
  assert.equal(classicLog.commits.length, 3)
  assert.ok(seenSelf.every(value => value === undefined), 'Classic sessions must not inherit a private Bot identity')

  // Private Bot folders stay closed for Classic sessions.
  const classicPrivate = await failure(call(gitRoutes(rtFor(REPO, {
    selfOf: () => undefined,
    ctx: { sessions: new Map([['classic-live', { id: 'classic-live' }]]) },
    privateOwnerOf: async (_target, { self }) => (self === undefined ? { id: 'bot-private' } : undefined),
  })), 'git-repo', { sessionId: 'classic-live' }))
  assert.equal(classicPrivate?.code, 'bot/refused')
  assert.match(classicPrivate.message, /private Bot/)

  // Cold owned Classic Agent session present in rt.agentOf recovers its own persisted
  // cwd passively and never falls back to the team workspace.
  const coldTeamRepo = tempRepo(t, 'cold-classic-team')
  const coldSessionRepo = tempRepo(t, 'cold-classic-own')
  writeFileSync(join(coldSessionRepo, 'own.txt'), 'hi\n')
  git(coldSessionRepo, 'add', 'own.txt')
  commit(coldSessionRepo, 'own commit')
  let resolveRootsCalls = 0
  const coldClassic = await call(gitRoutes(rtFor(coldTeamRepo, {
    selfOf: () => undefined,
    agentOf: id => (id === 'classic-cold' ? { id: 'agent-1' } : undefined),
    resolveWorkspaceRoots: async () => {
      resolveRootsCalls += 1
      return [{ path: coldTeamRepo, name: 'team', primary: true }]
    },
    ctx: {
      sessions: new Map(),
      get: key => (key === 'sessionPersistence'
        ? { list: async () => [{ header: { id: 'classic-cold', cwd: coldSessionRepo } }] }
        : undefined),
    },
  })), 'git-repo', { sessionId: 'classic-cold' })
  assert.equal(coldClassic.root, coldSessionRepo)
  assert.equal(resolveRootsCalls, 0, 'cold Classic session must not call resolveWorkspaceRoots fallback')

  // Cold Classic Agent session whose persisted cwd cannot be recovered returns bot/not-found
  // rather than silently returning the team workspace.
  const coldUnrecoverable = await failure(call(gitRoutes(rtFor(coldTeamRepo, {
    selfOf: () => undefined,
    agentOf: id => (id === 'classic-missing-cwd' ? { id: 'agent-2' } : undefined),
    resolveWorkspaceRoots: async () => {
      resolveRootsCalls += 1
      return [{ path: coldTeamRepo, name: 'team', primary: true }]
    },
    ctx: {
      sessions: new Map(),
      get: key => (key === 'sessionPersistence' ? { list: async () => [] } : undefined),
    },
  })), 'git-repo', { sessionId: 'classic-missing-cwd' }))
  assert.equal(coldUnrecoverable?.code, 'bot/not-found')
  assert.equal(resolveRootsCalls, 0)

  // Bot-scoped id present in rt.botOf passes its bot id as self.
  let botSelf
  const botScoped = await call(gitRoutes(rtFor(REPO, {
    selfOf: () => undefined,
    botOf: id => (id === 'bot-a' ? { id: 'bot-a' } : undefined),
    privateOwnerOf: async (_target, { self }) => { botSelf = self; return undefined },
  })), 'git-repo', { sessionId: 'bot-a' })
  assert.equal(botScoped.root, REPO)
  assert.equal(botSelf, 'bot-a')

  // Random unknown id is still rejected.
  const unknown = await failure(call(classicRoutes, 'git-repo', { sessionId: 'random-unknown-id' }))
  assert.equal(unknown?.code, 'bot/not-found')
})

test('resolveInRoot rejects Windows UNC and device namespace paths before realpath', async () => {
  const probed = []
  const winRt = (root) => rtFor(root, {
    resolveWorkspaceRoots: async () => [{ path: root, name: 'work', primary: true }],
    realBeyond: async (target) => {
      if (target !== root) probed.push(target)
      return target
    },
    real: async (target) => {
      if (target !== root) probed.push(target)
      return target
    },
  })

  const routes = gitRoutes(winRt('C:\\work'), { platform: 'win32' })
  for (const bad of [
    '\\\\evil-host\\share\\repo',
    '//evil-host/share/repo',
    '\\\\?\\C:\\work\\repo',
    '\\\\.\\PhysicalDrive0',
    '//?/C:/work/repo',
    '\\??\\C:\\work\\repo',
  ]) {
    const error = await failure(call(routes, 'git-repo', { sessionId: 's1', path: bad }))
    assert.equal(error?.code, 'bot/refused', bad)
  }
  assert.deepEqual(probed, [], 'UNC/device paths outside roots must never reach realpath')

  // Outside-root Windows absolute drive paths are also rejected before realpath.
  const otherDrive = await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'D:\\outside\\repo' }))
  assert.equal(otherDrive?.code, 'bot/refused')
  assert.deepEqual(probed, [], 'outside-root Windows paths must never reach realpath')

  // UNC path escaping an authorized UNC root is also rejected before realpath.
  const uncRoutes = gitRoutes(winRt('\\\\fileserver\\team\\work'), { platform: 'win32' })
  const escaped = await failure(call(uncRoutes, 'git-repo', { sessionId: 's1', path: '\\\\fileserver\\team\\work\\..\\other' }))
  assert.equal(escaped?.code, 'bot/refused')
  assert.deepEqual(probed, [], 'UNC traversal leaving an authorized UNC root must not reach realpath')

  // UNC path lexically inside an authorized UNC root passes lexical containment (reaches stat() check, not bot/refused).
  const inside = await failure(call(uncRoutes, 'git-repo', { sessionId: 's1', path: '\\\\fileserver\\team\\work\\sub' }))
  assert.equal(inside?.code, 'bot/invalid', 'reaches stat() check after passing lexical containment')
})

const withFakeGitInPath = async (t, scriptBody, fn) => {
  const binDir = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-fake-git-')))
  t.after(() => rmSync(binDir, { recursive: true, force: true, maxRetries: 5 }))
  const fakeGit = join(binDir, 'git')
  writeFileSync(fakeGit, scriptBody)
  chmodSync(fakeGit, 0o755)
  const previousPath = process.env.PATH
  process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`
  try {
    return await fn()
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  }
}

test('pre-fencing rejects external .git pointers and config [include]/[includeIf] BEFORE spawning git', { skip: process.platform === 'win32' }, async (t) => {
  const outside = tempRepo(t, 'prefence-outside')
  writeFileSync(join(outside, 's.txt'), 'secret\n')
  git(outside, 'add', 's.txt')
  commit(outside, 'outside commit')

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-prefence-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  // (a) .git file with UNC gitdir pointer (\\attacker\share\repo and //attacker/share/repo on win32).
  const uncBackslash = join(workspace, 'unc-backslash')
  mkdirSync(uncBackslash)
  writeFileSync(join(uncBackslash, '.git'), 'gitdir: \\\\attacker\\share\\repo\n')

  const uncForward = join(workspace, 'unc-forward')
  mkdirSync(uncForward)
  writeFileSync(join(uncForward, '.git'), 'gitdir: //attacker/share/repo\n')

  // (b) .git symlink outside workspace.
  const symGit = join(workspace, 'sym-git')
  mkdirSync(symGit)
  symlinkSync(join(outside, '.git'), join(symGit, '.git'))

  // (c) .git/commondir pointing outside workspace.
  const badCommon = join(workspace, 'bad-commondir')
  mkdirSync(badCommon)
  git(badCommon, 'init', '-q', '-b', 'main')
  writeFileSync(join(badCommon, '.git', 'commondir'), `${join(outside, '.git')}\n`)

  // (d) .git/config with [include] pointing outside workspace.
  const incOutside = join(workspace, 'inc-outside')
  mkdirSync(incOutside)
  git(incOutside, 'init', '-q', '-b', 'main')
  writeFileSync(join(incOutside, '.git', 'config'), `[core]\n\tbare = false\n[include]\n\tpath = ${join(outside, '.git', 'config')}\n`)

  // (e) .git/config with inline [Include] Path = \\\\attacker\\share\\cfg.
  const incUnc = join(workspace, 'inc-unc')
  mkdirSync(incUnc)
  git(incUnc, 'init', '-q', '-b', 'main')
  writeFileSync(join(incUnc, '.git', 'config'), '[core]\n\tbare = false\n[Include] Path = "\\\\\\\\attacker\\\\share\\\\cfg"\n')

  // (f) .git/config with [includeIf "gitdir:/"] pointing outside workspace.
  const incIf = join(workspace, 'inc-if')
  mkdirSync(incIf)
  git(incIf, 'init', '-q', '-b', 'main')
  writeFileSync(join(incIf, '.git', 'config'), `[core]\n\tbare = false\n[includeIf "gitdir:/"]\n\tpath = ${join(outside, '.git', 'config')}\n`)

  // (g) Transitive [include]: local cfg -> outside cfg.
  const incChain = join(workspace, 'inc-chain')
  mkdirSync(incChain)
  git(incChain, 'init', '-q', '-b', 'main')
  const hopCfg = join(incChain, 'hop.gitconfig')
  writeFileSync(hopCfg, `[include]\n\tpath = ${join(outside, '.git', 'config')}\n`)
  writeFileSync(join(incChain, '.git', 'config'), `[core]\n\tbare = false\n[include]\n\tpath = ${hopCfg}\n`)

  // (h) .git/config including a private Bot repo's config inside the same workspace.
  const privateRepo = join(workspace, 'private-bot-cfg')
  mkdirSync(privateRepo)
  git(privateRepo, 'init', '-q', '-b', 'main')
  const incPrivate = join(workspace, 'inc-private')
  mkdirSync(incPrivate)
  git(incPrivate, 'init', '-q', '-b', 'main')
  writeFileSync(join(incPrivate, '.git', 'config'), `[core]\n\tbare = false\n[include]\n\tpath = ${join(privateRepo, '.git', 'config')}\n`)

  // (i) Plain non-git directory inside workspace.
  const plain = join(workspace, 'plain-dir')
  mkdirSync(plain)

  const configCases = [
    ['inc-empty-quote', `"" ${JSON.stringify(join(outside, '.git', 'config'))}`],
    ['inc-continuation', `\\\n  ${JSON.stringify(join(outside, '.git', 'config'))}`],
    ['inc-posix-backslash', JSON.stringify('../missing\\config')],
  ]
  for (const [name, value] of configCases) {
    const dir = join(workspace, name)
    mkdirSync(dir)
    git(dir, 'init', '-q', '-b', 'main')
    writeFileSync(join(dir, '.git', 'config'), `[include]\n  path = ${value}\n`)
    if (name === 'inc-posix-backslash') symlinkSync(join(outside, '.git', 'config'), join(dir, 'missing\\config'))
  }

  const spawnMarker = join(workspace, 'git-spawned.marker')
  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const routes = gitRoutes(rtFor(workspace))
    for (const relPath of ['unc-backslash', 'sym-git', 'bad-commondir', 'inc-outside', 'inc-unc', 'inc-if', 'inc-chain', ...configCases.map(([name]) => name)]) {
      const err = await failure(call(routes, 'git-repo', { sessionId: 's1', path: relPath }))
      assert.equal(err?.code, 'bot/refused', relPath)
    }
    const uncForwardErr = await failure(call(gitRoutes(rtFor(workspace), { platform: 'win32' }), 'git-repo', { sessionId: 's1', path: 'unc-forward' }))
    assert.equal(uncForwardErr?.code, 'bot/refused', 'unc-forward')

    const privErr = await failure(call(gitRoutes(rtFor(workspace, {
      privateOwnerOf: async target => (target.startsWith(privateRepo) ? { id: 'bot-private' } : undefined),
    })), 'git-repo', { sessionId: 's1', path: 'inc-private' }))
    assert.equal(privErr?.code, 'bot/refused')
    assert.match(privErr.message, /private Bot/)

    const plainErr = await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'plain-dir' }))
    assert.equal(plainErr?.code, 'bot/not-found')

    assert.equal(existsSync(spawnMarker), false, 'git subprocess must NOT be spawned before pre-fencing succeeds')
  })

  // GIT_CEILING_DIRECTORIES is set explicitly from ceilingDirs and never inherited from host env.
  const prevCeiling = process.env.GIT_CEILING_DIRECTORIES
  process.env.GIT_CEILING_DIRECTORIES = '/attacker/ceiling'
  try {
    assert.equal(gitEnv().GIT_CEILING_DIRECTORIES, undefined)
    assert.equal(gitEnv([], { ceilingDirs: ['/tmp/ws-parent', '/var/other'] }).GIT_CEILING_DIRECTORIES, `/tmp/ws-parent${delimiter}/var/other`)
  } finally {
    if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
    else process.env.GIT_CEILING_DIRECTORIES = prevCeiling
  }
})

test('multi-hop symlinks and symlinked intermediate directories never invoke realPathOf on hop targets', { skip: process.platform === 'win32' }, async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-multihop-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  // Case 1: 2-hop symlink inside .git/info: hop1 -> hop2 -> \\attacker\share\evil.
  const repo1 = join(workspace, 'r1')
  mkdirSync(repo1)
  git(repo1, 'init', '-q', '-b', 'main')
  symlinkSync('hop2', join(repo1, '.git', 'info', 'hop1'))
  symlinkSync('\\\\attacker\\share\\evil', join(repo1, '.git', 'info', 'hop2'))

  // Case 2: 2-hop symlink ending in Windows device namespace: hop1 -> hop2 -> \\?\C:\Windows\evil.
  const repo2 = join(workspace, 'r2')
  mkdirSync(repo2)
  git(repo2, 'init', '-q', '-b', 'main')
  symlinkSync('hop2', join(repo2, '.git', 'info', 'hop1'))
  symlinkSync('\\\\?\\C:\\Windows\\evil', join(repo2, '.git', 'info', 'hop2'))

  // Case 3: symlink traversing an intermediate symlinked directory pointing to UNC share.
  const repo3 = join(workspace, 'r3')
  mkdirSync(repo3)
  git(repo3, 'init', '-q', '-b', 'main')
  symlinkSync('\\\\attacker\\share', join(repo3, '.git', 'info', 'dirlink'))
  symlinkSync('dirlink/evil', join(repo3, '.git', 'info', 'hop1'))

  const seenRealPaths = []
  const spyRt = rtFor(workspace, {
    realBeyond: async (target) => {
      seenRealPaths.push(target)
      return await realpath(target)
    },
    real: async (target) => {
      seenRealPaths.push(target)
      return await realpath(target)
    },
  })
  const routes = gitRoutes(spyRt)

  for (const name of ['r1', 'r2', 'r3']) {
    const err = await failure(call(routes, 'git-repo', { sessionId: 's1', path: name }))
    assert.equal(err?.code, 'bot/refused', name)
  }
  const touchedSymlinkHop = seenRealPaths.filter(p => /hop1|hop2|dirlink|attacker/i.test(p))
  assert.deepEqual(touchedSymlinkHop, [], 'realPathOf must NEVER be called on symlink hops or intermediate symlink dirs')
})

test('assertDirTreeReadable refuses intra-workspace symlinks out of .git and enforces depth ceilings', { skip: process.platform === 'win32' }, async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-crawl-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  // Create unrelated workspace folders alongside the repo.
  mkdirSync(join(workspace, 'sibling-project', 'node_modules', 'pkg'), { recursive: true })

  // 1. .git/info/ws -> ../.. (points to workspace root).
  const repoWs = join(workspace, 'repo-ws-link')
  mkdirSync(repoWs)
  git(repoWs, 'init', '-q', '-b', 'main')
  symlinkSync(workspace, join(repoWs, '.git', 'info', 'ws'))
  const eWs = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'repo-ws-link' }))
  assert.equal(eWs?.code, 'bot/refused')

  // 2. .git/info itself symlinked to workspace root.
  const repoInfo = join(workspace, 'repo-info-link')
  mkdirSync(repoInfo)
  git(repoInfo, 'init', '-q', '-b', 'main')
  rmSync(join(repoInfo, '.git', 'info'), { recursive: true, force: true })
  symlinkSync(workspace, join(repoInfo, '.git', 'info'))
  const eInfo = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'repo-info-link' }))
  assert.equal(eInfo?.code, 'bot/refused')

  // 3. .git/objects symlinked to workspace root.
  const repoObj = join(workspace, 'repo-obj-link')
  mkdirSync(repoObj)
  git(repoObj, 'init', '-q', '-b', 'main')
  rmSync(join(repoObj, '.git', 'objects'), { recursive: true, force: true })
  symlinkSync(workspace, join(repoObj, '.git', 'objects'))
  const eObj = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'repo-obj-link' }))
  assert.equal(eObj?.code, 'bot/refused')

  // 4. Deep directory nesting inside .git/info exceeding GIT_STORE_MAX_DEPTH (32) fails closed.
  const repoDeep = join(workspace, 'repo-deep')
  mkdirSync(repoDeep)
  git(repoDeep, 'init', '-q', '-b', 'main')
  let deepDir = join(repoDeep, '.git', 'info')
  for (let i = 0; i < 35; i += 1) deepDir = join(deepDir, `d${i}`)
  mkdirSync(deepDir, { recursive: true })
  const eDeep = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'repo-deep' }))
  assert.equal(eDeep?.code, 'bot/refused')
})

test('git-log accepts valid non-ASCII and @ branch names while still rejecting forbidden ref syntax', async (t) => {
  const dir = tempRepo(t, 'unicode-refs')
  writeFileSync(join(dir, 'a.txt'), 'hi\n')
  git(dir, 'add', 'a.txt')
  commit(dir, 'initial')
  git(dir, 'branch', 'feat/\u4e2d\u6587')
  git(dir, 'branch', 'user@host/topic')

  const routes = gitRoutes(rtFor(dir))
  const repo = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.ok(repo.branches.some(b => b.name === 'feat/\u4e2d\u6587'))
  assert.ok(repo.branches.some(b => b.name === 'user@host/topic'))

  const zhLog = await call(routes, 'git-log', { sessionId: 's1', ref: 'feat/\u4e2d\u6587' })
  assert.equal(zhLog.ref, 'feat/\u4e2d\u6587')
  assert.equal(zhLog.commits.length, 1)

  const atLog = await call(routes, 'git-log', { sessionId: 's1', ref: 'user@host/topic' })
  assert.equal(atLog.ref, 'user@host/topic')
  assert.equal(atLog.commits.length, 1)

  for (const badRef of ['main@{0}', '^main', 'main~1', 'main:a.txt', 'feat/a b', 'feat/a\\b', '@', '/leading', 'trailing/', 'a//b', 'a/.b', 'a\x00b']) {
    const err = await failure(call(routes, 'git-log', { sessionId: 's1', ref: badRef }))
    assert.equal(err?.code, 'bot/invalid', badRef)
  }
})

test('gitRoutes forwards AbortSignal to cancel pre-aborted and in-flight git commands', async (t) => {
  const routes = gitRoutes(rtFor(REPO))
  const aborted = new AbortController()
  aborted.abort()

  for (const [endpoint, body] of [
    ['git-repo', { sessionId: 's1' }],
    ['git-log', { sessionId: 's1' }],
    ['git-commit', { sessionId: 's1', sha: 'deadbeef' }],
  ]) {
    const err = await failure(routes[endpoint].handler({ body, signal: aborted.signal }))
    assert.equal(err?.name, 'AbortError', endpoint)
  }

  if (process.platform !== 'win32') {
    const slowController = new AbortController()
    const startedAt = Date.now()
    setTimeout(() => slowController.abort(), 50)
    await withFakeGitInPath(t, '#!/bin/sh\nexec sleep 10\n', async () => {
      const err = await failure(routes['git-repo'].handler({ body: { sessionId: 's1' }, signal: slowController.signal }))
      assert.equal(err?.name, 'AbortError')
      assert.ok(Date.now() - startedAt < 5000, 'in-flight git child process must terminate quickly on abort')
    })
  }
})

test('arbitrary top-level $GIT_DIR symlinks, sharedindex.* symlinks and $GIT_DIR/<ref> escapes are refused before spawning git', { skip: process.platform === 'win32' }, async (t) => {
  const outside = tempRepo(t, 'top-gitdir-outside')
  writeFileSync(join(outside, 's.txt'), 'secret\n')
  git(outside, 'add', 's.txt')
  commit(outside, 'outside secret')

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-topsym-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  const makeRepo = (name) => {
    const dir = join(workspace, name)
    mkdirSync(dir)
    git(dir, 'init', '-q', '-b', 'main')
    return dir
  }

  // 1. Arbitrary top-level symlink `.git/EVIL` -> outside file.
  const rEvil = makeRepo('top-evil')
  symlinkSync(join(outside, '.git', 'HEAD'), join(rEvil, '.git', 'EVIL'))

  // 2. Arbitrary top-level symlink `.git/EVIL` -> UNC target.
  const rEvilUnc = makeRepo('top-evil-unc')
  symlinkSync('\\\\attacker.example\\share\\ref', join(rEvilUnc, '.git', 'EVIL'))

  // 3. Arbitrary top-level symlinked directory `.git/evil_dir` -> outside `.git`.
  const rEvilDir = makeRepo('top-evil-dir')
  symlinkSync(join(outside, '.git'), join(rEvilDir, '.git', 'evil_dir'))

  // 4. Split-index `.git/sharedindex.<oid>` symlink -> outside file.
  const rSharedIdx = makeRepo('top-sharedindex')
  symlinkSync(join(outside, '.git', 'index'), join(rSharedIdx, '.git', 'sharedindex.deadbeef'))

  const rMetadata = makeRepo('metadata-ref')
  writeFileSync(join(rMetadata, '.git', 'description'), 'ref: invalid ref name\n')
  const rOversized = makeRepo('oversized-ref')
  writeFileSync(join(rOversized, '.git', 'LARGE'), `ref: refs/heads/main\n${'x'.repeat(70 * 1024)}`)

  // 5. Real subdirectory `.git/evil_dir/` containing symlink leaf & symref -> outside.
  const rSubRef = makeRepo('sub-ref-escape')
  mkdirSync(join(rSubRef, '.git', 'evil_dir'))
  symlinkSync(join(outside, '.git', 'HEAD'), join(rSubRef, '.git', 'evil_dir', 'leaf'))
  writeFileSync(join(rSubRef, '.git', 'evil_dir', 'sym'), 'ref: evil_dir/leaf\n')

  const spawnMarker = join(workspace, 'git-spawned.marker')
  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const routes = gitRoutes(rtFor(workspace))
    assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', path: 'metadata-ref', ref: 'description' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', path: 'oversized-ref', ref: 'LARGE' })))?.code, 'bot/refused')
    for (const name of ['top-evil', 'top-evil-unc', 'top-evil-dir', 'top-sharedindex']) {
      assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: name })))?.code, 'bot/refused', `git-repo ${name}`)
    }
    assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', path: 'top-evil', ref: 'EVIL' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', path: 'top-evil-unc', ref: 'EVIL' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', path: 'sub-ref-escape', ref: 'evil_dir/leaf' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', path: 'sub-ref-escape', ref: 'evil_dir/sym' })))?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git subprocess must NOT be spawned on escaping $GIT_DIR symlinks or refs')
  })
})

test('resolveInRoot checks body.path segments with lstat before ever calling realPathOf', { skip: process.platform === 'win32' }, async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-pathsym-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  mkdirSync(join(workspace, 'sub'))
  symlinkSync('\\\\attacker.example\\share\\x', join(workspace, 'link'))
  symlinkSync('\\\\?\\C:\\Windows\\evil', join(workspace, 'sub', 'devlink'))
  symlinkSync('\\\\attacker.example\\share', join(workspace, 'dirlink'))

  const seenRealPaths = []
  const spyRt = rtFor(workspace, {
    realBeyond: async (target) => {
      seenRealPaths.push(target)
      return await realpath(target)
    },
    real: async (target) => {
      seenRealPaths.push(target)
      return await realpath(target)
    },
  })
  const routes = gitRoutes(spyRt)

  for (const rel of ['link', 'sub/devlink', 'dirlink/sub']) {
    const err = await failure(call(routes, 'git-repo', { sessionId: 's1', path: rel }))
    assert.equal(err?.code, 'bot/refused', rel)
  }
  const leaked = seenRealPaths.filter(p => /link|devlink|dirlink|attacker/i.test(p))
  assert.deepEqual(leaked, [], 'realPathOf must NEVER be called on workspace symlinks targeting UNC/device paths')
})

test('column.ui and column.tag = always do not corrupt tag lists', async (t) => {
  const dir = tempRepo(t, 'column-tags')
  writeFileSync(join(dir, 'a.txt'), 'x\n')
  git(dir, 'add', 'a.txt')
  commit(dir, 'tagged commit')
  const sha = git(dir, 'rev-parse', 'HEAD').trim()
  const expected = ['v1', 'v2', 'v3', 'v4', 'v5']
  for (const tag of expected) git(dir, 'tag', tag)
  git(dir, 'config', 'column.ui', 'always')
  git(dir, 'config', 'column.tag', 'always')

  const routes = gitRoutes(rtFor(dir))
  const repo = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.deepEqual(repo.tags, expected)
  assert.equal(repo.counts.tags, expected.length)

  const detail = await call(routes, 'git-commit', { sessionId: 's1', sha })
  assert.deepEqual(detail.tags, expected)
})

test('symlinks in non-standard .git subdirs and HEAD/short-ref symref chains are refused pre-spawn', { skip: process.platform === 'win32' }, async (t) => {
  const outside = tempRepo(t, 'subdir-outside')
  writeFileSync(join(outside, 's.txt'), 'secret\n')
  git(outside, 'add', 's.txt')
  commit(outside, 'outside secret')

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-subdir-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  // 1. `.git/logs/escape` symlink + `.git/HEAD` -> `ref: logs/escape` (triggered on git-repo / default git-log / git-commit).
  const rLogs = join(workspace, 'head-logs-escape')
  mkdirSync(rLogs)
  git(rLogs, 'init', '-q', '-b', 'main')
  mkdirSync(join(rLogs, '.git', 'logs'), { recursive: true })
  symlinkSync(join(outside, '.git', 'refs', 'heads', 'main'), join(rLogs, '.git', 'logs', 'escape'))
  writeFileSync(join(rLogs, '.git', 'HEAD'), 'ref: logs/escape\n')

  // 2. Arbitrary subdir `.git/x/escape` -> UNC target + short ref `refs/heads/main` -> `ref: x/escape`.
  const rShortRef = join(workspace, 'short-ref-escape')
  mkdirSync(rShortRef)
  git(rShortRef, 'init', '-q', '-b', 'main')
  mkdirSync(join(rShortRef, '.git', 'x'), { recursive: true })
  symlinkSync('\\\\attacker.invalid\\share\\probe', join(rShortRef, '.git', 'x', 'escape'))
  writeFileSync(join(rShortRef, '.git', 'refs', 'heads', 'main'), 'ref: x/escape\n')

  const spawnMarker = join(workspace, 'git-spawned.marker')
  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const routes = gitRoutes(rtFor(workspace))
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'head-logs-escape' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', path: 'head-logs-escape' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-commit', { sessionId: 's1', path: 'head-logs-escape', sha: 'deadbeef' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'short-ref-escape' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', path: 'short-ref-escape', ref: 'main' })))?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git subprocess must NOT spawn when .git subdirs or symref chains escape')
  })
})

test('neutralized repo-local excludesfile/attributesfile/orderfile/mailmap.file pointing outside succeed safely while outside [include] is refused pre-spawn', async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-orderfile-')))
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-orderfile-out-')))
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5 })
    rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const extIgnore = join(outsideDir, 'global.gitignore')
  writeFileSync(extIgnore, 'should-not-be-ignored.txt\n')
  const extMailmap = join(outsideDir, 'mailmap')
  writeFileSync(extMailmap, 'Mapped <mapped@example.com> <ann@example.com>\n')

  const makeWithConfig = (name, cfgBody) => {
    const dir = join(workspace, name)
    mkdirSync(dir)
    git(dir, 'init', '-q', '-b', 'main')
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    git(dir, 'add', 'a.txt')
    commit(dir, 'init')
    const sha = git(dir, 'rev-parse', 'HEAD').trim()
    writeFileSync(join(dir, '.git', 'config'), `[core]\n\tbare = false\n${cfgBody}`)
    return { dir, sha }
  }

  const rNeutralized = makeWithConfig(
    'neutralized-paths',
    `[core]\n\texcludesfile = ${extIgnore.replace(/\\/g, '/')}\n\tattributesfile = ${extIgnore.replace(/\\/g, '/')}\n[diff]\n\torderFile = ${process.platform === 'win32' ? 'NUL' : '/dev/zero'}\n[mailmap]\n\tfile = ${extMailmap.replace(/\\/g, '/')}\n`,
  )
  writeFileSync(join(rNeutralized.dir, 'should-not-be-ignored.txt'), 'visible\n')

  const rUncOrder = makeWithConfig('order-unc', '[diff]\n\torderFile = "\\\\\\\\attacker.invalid\\\\share\\\\probe"\n')

  const rInc = makeWithConfig('inc-outside', '')
  const outCfg = join(outsideDir, 'outside.cfg')
  writeFileSync(outCfg, '[core]\n\tbare = false\n')
  writeFileSync(join(rInc.dir, '.git', 'config'), `[core]\n\tbare = false\n[include]\n\tpath = ${outCfg.replace(/\\/g, '\\\\')}\n`)

  const routes = gitRoutes(rtFor(workspace))
  // Repo-local excludesfile/attributesfile/orderfile/mailmap.file pointing outside succeed
  // and remain neutralized by SAFE_GIT_ARGS (external gitignore and mailmap have no effect).
  const repo = await call(routes, 'git-repo', { sessionId: 's1', path: 'neutralized-paths' })
  assert.equal(repo.root, rNeutralized.dir)
  assert.ok(repo.status.entries.some(entry => entry.path === 'should-not-be-ignored.txt'), 'external excludesfile must be neutralized')
  const detail = await call(routes, 'git-commit', { sessionId: 's1', path: 'neutralized-paths', sha: rNeutralized.sha })
  assert.equal(detail.authorName, ANN.name, 'external mailmap.file must be neutralized')
  const uncDetail = await call(routes, 'git-commit', { sessionId: 's1', path: 'order-unc', sha: rUncOrder.sha })
  assert.equal(uncDetail.sha, rUncOrder.sha)

  if (process.platform !== 'win32') {
    // External [include] is still refused pre-spawn.
    const spawnMarker = join(workspace, 'git-spawned.marker')
    await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
      assert.equal((await failure(call(routes, 'git-commit', { sessionId: 's1', path: 'inc-outside', sha: rInc.sha })))?.code, 'bot/refused')
      assert.equal(existsSync(spawnMarker), false, 'git subprocess must NOT spawn when [include] points outside allowed roots')
    })

    // Even if GIT_CONFIG_GLOBAL sets diff.orderFile=/dev/zero, SAFE_GIT_ARGS overrides it.
    const globalCfg = join(workspace, 'global.gitconfig')
    writeFileSync(globalCfg, '[diff]\n\torderFile = /dev/zero\n')
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = globalCfg
    try {
      const clean = tempRepo(t, 'order-global')
      writeFileSync(join(clean, 'f.txt'), 'ok\n')
      git(clean, 'add', 'f.txt')
      commit(clean, 'clean commit')
      const sha = git(clean, 'rev-parse', 'HEAD').trim()
      const cleanDetail = await call(gitRoutes(rtFor(clean)), 'git-commit', { sessionId: 's1', sha })
      assert.equal(cleanDetail.sha, sha)
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal
    }
  } else {
    assert.equal((await failure(call(routes, 'git-commit', { sessionId: 's1', path: 'inc-outside', sha: rInc.sha })))?.code, 'bot/refused')
  }
})

test('valid branches and tags colliding with .git entries (logs, index, info, hooks, refs, feature) work in git-log', async (t) => {
  const dir = tempRepo(t, 'ref-collisions')
  // Create enough tracked files so `.git/index` exceeds GIT_POINTER_MAX_BYTES (64 KB).
  const bulkDir = join(dir, 'bulk')
  mkdirSync(bulkDir)
  for (let i = 0; i < 850; i += 1) {
    writeFileSync(join(bulkDir, `file-with-long-name-to-grow-index-${String(i).padStart(4, '0')}.txt`), 'x\n')
  }
  git(dir, 'add', 'bulk')
  commit(dir, 'large index commit')
  assert.ok(statSync(join(dir, '.git', 'index')).size > 64 * 1024, 'fixture must create >64KB .git/index')

  for (const branch of ['logs', 'index', 'info', 'hooks', 'refs', 'feature/x']) {
    git(dir, 'branch', branch)
  }
  git(dir, 'tag', 'feature')

  const routes = gitRoutes(rtFor(dir))
  for (const ref of ['logs', 'index', 'info', 'hooks', 'refs', 'feature']) {
    const log = await call(routes, 'git-log', { sessionId: 's1', ref })
    assert.equal(log.ref, ref)
    assert.equal(log.commits.length, 1, `git-log must succeed for ref colliding with .git/${ref}`)
  }
})

test('nested authorized workspace roots allow reading a parent monorepo from a child primary folder', async (t) => {
  const monorepo = tempRepo(t, 'nested-monorepo')
  const sub = join(monorepo, 'packages', 'app')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'index.js'), 'export const x = 1\n')
  git(monorepo, 'add', '.')
  commit(monorepo, 'monorepo commit')
  const sha = git(monorepo, 'rev-parse', 'HEAD').trim()

  const nestedRt = rtFor(sub, {
    resolveWorkspaceRoots: async () => [
      { path: sub, name: 'app', primary: true },
      { path: monorepo, name: 'monorepo', primary: false },
    ],
  })
  const routes = gitRoutes(nestedRt)

  const repo = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.equal(repo.root, monorepo)
  const log = await call(routes, 'git-log', { sessionId: 's1' })
  assert.equal(log.commits[0].sha, sha)
  const detail = await call(routes, 'git-commit', { sessionId: 's1', sha })
  assert.equal(detail.sha, sha)
})

test('resolveInAllowedRoots does not mask bot/refused on relative paths when extra folders exist', { skip: process.platform === 'win32' }, async (t) => {
  const outside = tempRepo(t, 'rel-outside')
  const primary = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-primary-')))
  const extra = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-extra-')))
  t.after(() => {
    rmSync(primary, { recursive: true, force: true, maxRetries: 5 })
    rmSync(extra, { recursive: true, force: true, maxRetries: 5 })
  })

  // Symlink in primary escaping outside roots, plus a same-named valid repo in extra root.
  symlinkSync(outside, join(primary, 'escape'))
  const extraSameName = join(extra, 'escape')
  mkdirSync(extraSameName)
  git(extraSameName, 'init', '-q', '-b', 'main')

  const extraRt = rtFor(primary, {
    resolveWorkspaceRoots: async () => [
      { path: primary, name: 'primary', primary: true },
      { path: extra, name: 'extra', primary: false },
    ],
  })
  const routes = gitRoutes(extraRt)

  // Relative `escape` must stay scoped to primary and surface `bot/refused` (never fall back to extra).
  const relErr = await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'escape' }))
  assert.equal(relErr?.code, 'bot/refused')

  // Absolute path inside the extra folder still succeeds.
  const absRepo = await call(routes, 'git-repo', { sessionId: 's1', path: extraSameName })
  assert.equal(absRepo.root, extraSameName)
})

test('git-commit parses NUL-delimited numstat accurately for renames and special filenames', async (t) => {
  const dir = tempRepo(t, 'numstat-z')
  writeFileSync(join(dir, 'old.txt'), 'line1\nline2\n')
  git(dir, 'add', 'old.txt')
  commit(dir, 'base')
  git(dir, 'mv', 'old.txt', 'renamed.txt')
  writeFileSync(join(dir, 'renamed.txt'), 'line1\nline2\nline3\n')
  git(dir, 'add', '-A')
  commit(dir, 'rename file')
  const renameSha = git(dir, 'rev-parse', 'HEAD').trim()

  const routes = gitRoutes(rtFor(dir))
  const renamed = await call(routes, 'git-commit', { sessionId: 's1', sha: renameSha })
  assert.deepEqual(renamed.files, [{ path: 'renamed.txt', oldPath: 'old.txt', added: 1, deleted: 0, binary: false }])

  if (process.platform !== 'win32') {
    const specialDir = tempRepo(t, 'numstat-special')
    writeFileSync(join(specialDir, 'a\tb.txt'), 'tab\n')
    writeFileSync(join(specialDir, 'a\nb.txt'), 'newline\n')
    writeFileSync(join(specialDir, 'a"b\\c.txt'), 'quote-backslash\n')
    git(specialDir, 'add', '-A')
    commit(specialDir, 'special names')
    const specialSha = git(specialDir, 'rev-parse', 'HEAD').trim()

    const specialRoutes = gitRoutes(rtFor(specialDir))
    const detail = await call(specialRoutes, 'git-commit', { sessionId: 's1', sha: specialSha })
    const paths = detail.files.map(f => f.path).sort()
    assert.deepEqual(paths, ['a\tb.txt', 'a\nb.txt', 'a"b\\c.txt'].sort())

    // Rename involving tab and quote in the destination filename.
    git(specialDir, 'mv', 'a\tb.txt', 'moved\t"x".txt')
    git(specialDir, 'add', '-A')
    commit(specialDir, 'rename special')
    const moveSha = git(specialDir, 'rev-parse', 'HEAD').trim()
    const moved = await call(specialRoutes, 'git-commit', { sessionId: 's1', sha: moveSha })
    assert.deepEqual(moved.files, [{ path: 'moved\t"x".txt', oldPath: 'a\tb.txt', added: 0, deleted: 0, binary: false }])
  }
})

test('git-log builds unambiguous ref decorations for comma/NBSP branch names, annotated tags and detached HEAD', async (t) => {
  const dir = tempRepo(t, 'ref-decorations')
  writeFileSync(join(dir, 'a.txt'), 'hi\n')
  git(dir, 'add', 'a.txt')
  commit(dir, 'first')
  const sha = git(dir, 'rev-parse', 'HEAD').trim()

  git(dir, 'branch', 'feat/a,b')
  git(dir, 'branch', 'feat/a,\u00a0b')
  git(dir, 'tag', 'v1.0')
  git(dir, '-c', `user.name=${ANN.name}`, '-c', `user.email=${ANN.email}`, 'tag', '-a', 'v2.0', '-m', 'annotated release')

  const routes = gitRoutes(rtFor(dir))
  const log = await call(routes, 'git-log', { sessionId: 's1' })
  assert.deepEqual(log.commits[0].refs, {
    head: true,
    branches: ['feat/a,b', 'feat/a,\u00a0b', 'main'],
    remotes: [],
    tags: ['v1.0', 'v2.0'],
  })

  // Also verify detached HEAD marks head: true accurately.
  git(dir, 'checkout', '-q', '--detach', sha)
  const detached = await call(routes, 'git-log', { sessionId: 's1' })
  assert.equal(detached.commits[0].refs.head, true)
  assert.deepEqual(detached.commits[0].refs.branches, ['feat/a,b', 'feat/a,\u00a0b', 'main'])
})

test('empty decoy sub/.git directory does not bypass preFenceGitRepo for malicious ancestor .git', { skip: process.platform === 'win32' }, async (t) => {
  const outside = tempRepo(t, 'decoy-outside')
  writeFileSync(join(outside, 's.txt'), 'secret\n')
  git(outside, 'add', 's.txt')
  commit(outside, 'outside secret')

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-decoy-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  // 1. Malicious ancestor with symlinked .git + empty decoy sub/.git.
  const caseSym = join(workspace, 'case-sym')
  mkdirSync(join(caseSym, 'sub', '.git'), { recursive: true })
  symlinkSync(join(outside, '.git'), join(caseSym, '.git'))

  // 2. Malicious ancestor with UNC gitdir: pointer + empty decoy sub/.git.
  const caseUnc = join(workspace, 'case-unc')
  mkdirSync(join(caseUnc, 'sub', '.git'), { recursive: true })
  writeFileSync(join(caseUnc, '.git'), 'gitdir: \\\\attacker\\share\\repo\n')

  // 3. Malicious ancestor with external [include] + empty decoy sub/.git.
  const caseInc = join(workspace, 'case-inc')
  mkdirSync(caseInc)
  git(caseInc, 'init', '-q', '-b', 'main')
  writeFileSync(join(caseInc, '.git', 'config'), `[core]\n\tbare = false\n[include]\n\tpath = ${join(outside, '.git', 'config')}\n`)
  mkdirSync(join(caseInc, 'sub', '.git'), { recursive: true })

  // 4. Standalone empty decoy with no ancestor repo -> bot/not-found, 0 git spawns.
  const caseOnlyDecoy = join(workspace, 'only-decoy')
  mkdirSync(join(caseOnlyDecoy, 'sub', '.git'), { recursive: true })

  const spawnMarker = join(workspace, 'git-spawned.marker')
  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const routes = gitRoutes(rtFor(workspace))
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'case-sym/sub' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'case-unc/sub' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'case-inc/sub' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'only-decoy/sub' })))?.code, 'bot/not-found')
    assert.equal(existsSync(spawnMarker), false, 'git subprocess must NOT spawn on decoy sub/.git')
  })
})

test('config paths using %(prefix)/ or ~user/ interpolation are refused pre-spawn', async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-interp-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  const makeNested = (name, cfgBody) => {
    const dir = join(workspace, name, 'a', 'b', 'c', 'd', 'e')
    mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-q', '-b', 'main')
    writeFileSync(join(dir, '.git', 'config'), `[core]\n\tbare = false\n${cfgBody}`)
    return `${name}/a/b/c/d/e`
  }

  const pIncPrefix = makeNested('inc-prefix', '[include]\n\tpath = %(prefix)/../../../../../../etc/gitconfig\n')
  const pWtPrefix = makeNested('wt-prefix', '[core]\n\tworktree = %(prefix)/../../../../../../tmp\n')
  const pTildeUser = makeNested('tilde-user', '[include]\n\tpath = ~nobody/.gitconfig\n')
  const pExclPrefix = makeNested('excl-prefix', '[core]\n\texcludesfile = %(prefix)/../../../../../../etc/passwd\n')

  if (process.platform !== 'win32') {
    const spawnMarker = join(workspace, 'git-spawned.marker')
    await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
      const routes = gitRoutes(rtFor(workspace))
      for (const rel of [pIncPrefix, pWtPrefix, pTildeUser]) {
        assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: rel })))?.code, 'bot/refused', rel)
      }
      assert.equal(existsSync(spawnMarker), false, 'git subprocess must NOT spawn on %(prefix)/ or ~user/ include/worktree paths')
    })
  } else {
    const routes = gitRoutes(rtFor(workspace))
    for (const rel of [pIncPrefix, pWtPrefix, pTildeUser]) {
      assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: rel })))?.code, 'bot/refused', rel)
    }
  }
  // Neutralized excludesfile using %(prefix) does not block legitimate repos.
  const exclRepo = await call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: pExclPrefix })
  assert.ok(exclRepo.root.endsWith(join('excl-prefix', 'a', 'b', 'c', 'd', 'e')))
})

test('unused .git/hooks and .git/modules are not crawled while loose refs/ symrefs into .git/logs are still fenced', { skip: process.platform === 'win32' }, async (t) => {
  const outside = tempRepo(t, 'skipcrawl-outside')
  writeFileSync(join(outside, 's.txt'), 'secret\n')
  git(outside, 'add', 's.txt')
  commit(outside, 'outside secret')

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-skipcrawl-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  // 1. Repo with an unrelated symlink inside `.git/hooks/` and `.git/modules/` succeeds normally.
  const benign = join(workspace, 'benign')
  mkdirSync(benign)
  git(benign, 'init', '-q', '-b', 'main')
  writeFileSync(join(benign, 'a.txt'), 'ok\n')
  git(benign, 'add', 'a.txt')
  commit(benign, 'ok')
  mkdirSync(join(benign, '.git', 'hooks'), { recursive: true })
  symlinkSync(join(outside, 's.txt'), join(benign, '.git', 'hooks', 'pre-commit'))
  mkdirSync(join(benign, '.git', 'modules', 'sub'), { recursive: true })
  symlinkSync(join(outside, 's.txt'), join(benign, '.git', 'modules', 'sub', 'ignored'))

  const benignRepo = await call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'benign' })
  assert.equal(benignRepo.root, benign)

  // 2. Non-HEAD loose branch ref `refs/heads/sneaky` containing `ref: logs/escape` targeting outside MUST still be refused pre-spawn!
  const sneaky = join(workspace, 'sneaky')
  mkdirSync(sneaky)
  git(sneaky, 'init', '-q', '-b', 'main')
  mkdirSync(join(sneaky, '.git', 'logs'), { recursive: true })
  symlinkSync(join(outside, '.git', 'refs', 'heads', 'main'), join(sneaky, '.git', 'logs', 'escape'))
  writeFileSync(join(sneaky, '.git', 'refs', 'heads', 'sneaky'), 'ref: logs/escape\n')

  const spawnMarker = join(workspace, 'git-spawned.marker')
  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const err = await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'sneaky' }))
    assert.equal(err?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false)
  })
})

test('rootsOf preserves entry.primary: empty and relative paths fail when primary root is missing while absolute extra paths still work', async (t) => {
  const extra = tempRepo(t, 'surviving-extra')
  const sub = join(extra, 'sub')
  mkdirSync(sub)
  git(sub, 'init', '-q', '-b', 'main')
  writeFileSync(join(extra, 'e.txt'), 'extra\n')
  git(extra, 'add', 'e.txt')
  commit(extra, 'extra commit')

  const routes = gitRoutes(rtFor(extra, {
    resolveWorkspaceRoots: async () => [
      { path: extra, name: 'extra', primary: false },
    ],
  }))

  // Unqualified (empty) path fails when no primary root exists.
  const emptyErr = await failure(call(routes, 'git-repo', { sessionId: 's1' }))
  assert.equal(emptyErr?.code, 'bot/not-found')

  // Relative path also fails when no primary root exists (never redirects to extra/sub).
  const relErr = await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'sub' }))
  assert.equal(relErr?.code, 'bot/not-found')

  // Explicit absolute path inside the surviving extra root still succeeds.
  const absRepo = await call(routes, 'git-repo', { sessionId: 's1', path: extra })
  assert.equal(absRepo.root, extra)
})

test('embedded bare repository inside a workspace repo is refused pre-spawn with zero git spawns', { skip: process.platform === 'win32' }, async (t) => {
  const outside = tempRepo(t, 'embedded-outside')
  writeFileSync(join(outside, 's.txt'), 'secret\n')
  git(outside, 'add', 's.txt')
  commit(outside, 'outside secret')

  const workspace = tempRepo(t, 'embedded-ws')
  writeFileSync(join(workspace, 'root.txt'), 'ok\n')
  git(workspace, 'add', 'root.txt')
  commit(workspace, 'root commit')

  // Create an embedded bare repository with `bare = false; worktree = .` and external [include].
  const embedded = join(workspace, 'embedded')
  mkdirSync(join(embedded, 'objects'), { recursive: true })
  mkdirSync(join(embedded, 'refs', 'heads'), { recursive: true })
  mkdirSync(join(embedded, 'sub'), { recursive: true })
  writeFileSync(join(embedded, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(embedded, 'config'), `[core]\n\tbare = false\n\tworktree = .\n[include]\n\tpath = ${join(outside, '.git', 'config')}\n`)

  const spawnMarker = join(workspace, 'git-spawned.marker')
  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const routes = gitRoutes(rtFor(workspace))
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'embedded' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'embedded/sub' })))?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git subprocess must NOT spawn on embedded bare repositories')
  })
})

test('symlinked loose ref inside .git/refs/ bridging into .git/hooks/ is refused pre-spawn', { skip: process.platform === 'win32' }, async (t) => {
  const outside = tempRepo(t, 'symref-bridge-outside')
  writeFileSync(join(outside, 's.txt'), 'secret\n')
  git(outside, 'add', 's.txt')
  commit(outside, 'outside secret')

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-refsym-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  const dir = join(workspace, 'repo')
  mkdirSync(dir)
  git(dir, 'init', '-q', '-b', 'main')
  mkdirSync(join(dir, '.git', 'hooks'), { recursive: true })
  symlinkSync(join(outside, '.git', 'refs', 'heads', 'main'), join(dir, '.git', 'hooks', 'escape'))
  writeFileSync(join(dir, '.git', 'hooks', 'bridge'), 'ref: hooks/escape\n')
  symlinkSync('../../hooks/bridge', join(dir, '.git', 'refs', 'heads', 'pwn'))

  const spawnMarker = join(workspace, 'git-spawned.marker')
  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const routes = gitRoutes(rtFor(workspace))
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'repo' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', path: 'repo' })))?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git subprocess must NOT spawn on symlinked loose refs under .git/refs/')
  })
})

test('linked worktree HEAD symref pointing into commonDir skipped subdir is refused pre-spawn', { skip: process.platform === 'win32' }, async (t) => {
  const outside = tempRepo(t, 'wt-symref-outside')
  writeFileSync(join(outside, 's.txt'), 'secret\n')
  git(outside, 'add', 's.txt')
  commit(outside, 'outside secret')

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-wthead-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  const mainDir = join(workspace, 'main')
  const wtDir = join(workspace, 'wt')
  mkdirSync(mainDir)
  git(mainDir, 'init', '-q', '-b', 'main')
  writeFileSync(join(mainDir, 'a.txt'), 'hello\n')
  git(mainDir, 'add', 'a.txt')
  commit(mainDir, 'main init')
  git(mainDir, 'worktree', 'add', '-q', '-b', 'wt-branch', wtDir)

  // Place escaping symlink inside commonDir/hooks/ and point worktree gitDir/HEAD at it.
  mkdirSync(join(mainDir, '.git', 'hooks'), { recursive: true })
  symlinkSync(join(outside, '.git', 'refs', 'heads', 'main'), join(mainDir, '.git', 'hooks', 'escape'))
  writeFileSync(join(mainDir, '.git', 'worktrees', 'wt', 'HEAD'), 'ref: hooks/escape\n')

  const spawnMarker = join(workspace, 'git-spawned.marker')
  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const routes = gitRoutes(rtFor(workspace))
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'wt' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', path: 'wt' })))?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git subprocess must NOT spawn when linked worktree HEAD escapes via commonDir')
  })
})

test('commit subjects and bodies containing 0x1e/0x1f cannot forge or split rows in git-log or git-commit', async (t) => {
  const dir = tempRepo(t, 'nul-delims')
  writeFileSync(join(dir, 'a.txt'), 'hello\n')
  git(dir, 'add', 'a.txt')
  const trickySubject = 'forged\x1e999999\x1f9999\x1f\x1fFake\x1ffake@x\x1f2026-01-01T00:00:00Z\x1fspoof'
  const trickyBody = 'body\x1fpart1\x1epart2'
  commit(dir, `${trickySubject}\n\n${trickyBody}`)

  const routes = gitRoutes(rtFor(dir))
  const log = await call(routes, 'git-log', { sessionId: 's1' })
  assert.equal(log.commits.length, 1, 'must not split subject containing 0x1e/0x1f into forged commit rows')
  assert.equal(log.commits[0].subject, trickySubject)

  const detail = await call(routes, 'git-commit', { sessionId: 's1', sha: log.commits[0].sha })
  assert.equal(detail.subject, trickySubject)
  assert.equal(detail.body, trickyBody)
})

test('unborn HEAD repo returns empty commits for omitted ref/HEAD/unborn-branch but refuses nonexistent refs', async (t) => {
  const dir = tempRepo(t, 'unborn-refs')
  const routes = gitRoutes(rtFor(dir))

  for (const ref of [undefined, '', 'HEAD', 'main', 'refs/heads/main']) {
    const log = await call(routes, 'git-log', { sessionId: 's1', ...(ref === undefined ? {} : { ref }) })
    assert.deepEqual(log.commits, [], String(ref))
    assert.equal(log.hasMore, false)
  }

  for (const missingRef of ['no-such-branch', 'all']) {
    const missing = await failure(call(routes, 'git-log', { sessionId: 's1', ref: missingRef }))
    assert.equal(missing?.code, 'bot/refused', missingRef)
    assert.match(missing.message, /git log/)
  }
})

test('Git commands stay on the validated repository when core.worktree names another working tree', async (t) => {
  const source = tempRepo(t, 'worktree-source')
  const target = tempRepo(t, 'worktree-target')
  writeFileSync(join(source, 'source.txt'), 'source\n')
  git(source, 'add', '.')
  commit(source, 'source commit')
  const sha = git(source, 'rev-parse', 'HEAD').trim()
  writeFileSync(join(target, 'target.txt'), 'target\n')
  git(target, 'add', '.')
  commit(target, 'target commit')
  git(source, 'config', 'core.worktree', target)

  const routes = gitRoutes(rtFor(source, {
    resolveWorkspaceRoots: async () => [
      { path: source, primary: true },
      { path: target, primary: false },
    ],
  }))
  const repo = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.equal(repo.root, target)
  assert.equal(repo.head.sha, sha)
  assert.equal((await call(routes, 'git-log', { sessionId: 's1' })).commits[0].sha, sha)
  assert.equal((await call(routes, 'git-commit', { sessionId: 's1', sha })).subject, 'source commit')
})

test('relative includes from a symlinked Git config use the symlink location', { skip: process.platform === 'win32' }, async (t) => {
  const dir = tempRepo(t, 'config-symlink')
  const outside = tempRepo(t, 'config-outside')
  const nestedDir = join(dir, '.git', 'nested')
  const sibling = join(dir, '.git', 'sibling.gitconfig')
  mkdirSync(nestedDir)
  writeFileSync(join(nestedDir, 'settings'), '[include]\npath = sibling.gitconfig\n')
  writeFileSync(join(nestedDir, 'sibling.gitconfig'), '[demo]\nsource = target\n')
  writeFileSync(sibling, '[demo]\nsource = symlink\n')
  git(dir, 'config', '--add', 'include.path', 'settings.gitconfig')
  symlinkSync(join(nestedDir, 'settings'), join(dir, '.git', 'settings.gitconfig'))
  assert.equal(git(dir, 'config', '--includes', '--get', 'demo.source').trim(), 'symlink')
  const routes = gitRoutes(rtFor(dir))
  assert.equal((await call(routes, 'git-repo', { sessionId: 's1' })).root, dir)

  writeFileSync(sibling, `[include]\npath = ${relative(join(dir, '.git'), join(outside, '.git', 'config'))}\n`)
  const marker = join(dir, 'git-spawned')
  await withFakeGitInPath(t, `#!/bin/sh\nprintf x > "${marker}"\nexit 99\n`, async () => {
    const result = await failure(call(routes, 'git-repo', { sessionId: 's1' }))
    assert.equal(result?.code, 'bot/refused')
    assert.equal(result?.message, 'That repository keeps its objects outside the working folder')
  })
  assert.equal(existsSync(marker), false)
})

test('absolute multi-root lookup preserves a protected folder refusal', async (t) => {
  const primary = tempRepo(t, 'protected-primary')
  const extra = tempRepo(t, 'protected-extra')
  const routes = gitRoutes(rtFor(primary, {
    resolveWorkspaceRoots: async () => [
      { path: primary, primary: true },
      { path: extra, primary: false },
    ],
    isProtectedData: async path => path === primary,
  }))
  const error = await failure(call(routes, 'git-repo', { sessionId: 's1', path: primary }))
  assert.equal(error?.code, 'bot/refused')
  assert.match(error?.message, /DeepSeek Harness or team data/)
  const outside = await failure(call(routes, 'git-repo', { sessionId: 's1', path: tmpdir() }))
  assert.equal(outside?.message, 'That path is outside the allowed working folders')
})

test('absolute POSIX aliases can point to an allowed working folder', { skip: process.platform === 'win32' }, async (t) => {
  const primary = tempRepo(t, 'alias-primary')
  const extra = tempRepo(t, 'alias-extra')
  const aliases = tempRepo(t, 'alias-container')
  const alias = join(aliases, 'shortcut')
  symlinkSync(extra, alias)
  const routes = gitRoutes(rtFor(primary, {
    resolveWorkspaceRoots: async () => [
      { path: primary, primary: true },
      { path: extra, primary: false },
    ],
  }))
  assert.equal((await call(routes, 'git-repo', { sessionId: 's1', path: alias })).root, extra)
})

test('git-log requires a full ref when a branch and tag have the same short name', async (t) => {
  const dir = tempRepo(t, 'ambiguous-ref')
  writeFileSync(join(dir, 'tracked.txt'), 'one\n')
  git(dir, 'add', '.')
  commit(dir, 'tagged commit')
  git(dir, 'tag', 'release')
  writeFileSync(join(dir, 'tracked.txt'), 'two\n')
  git(dir, 'add', '.')
  commit(dir, 'branch commit')
  git(dir, 'branch', 'release')
  const sha = git(dir, 'rev-parse', 'HEAD').trim()
  const routes = gitRoutes(rtFor(dir))
  const log = ref => call(routes, 'git-log', { sessionId: 's1', ref })
  const error = await failure(log('release'))
  assert.equal(error?.code, 'bot/invalid')
  assert.match(error?.message, /ambiguous/)
  assert.equal((await log('refs/heads/release')).commits[0].subject, 'branch commit')
  assert.equal((await log('refs/tags/release')).commits[0].subject, 'tagged commit')
  assert.deepEqual((await call(routes, 'git-commit', { sessionId: 's1', sha })).branches, ['main', 'release'])
})

test('git-commit reports root commit stats even when log.showRoot is false', async (t) => {
  const dir = tempRepo(t, 'root-stats')
  writeFileSync(join(dir, 'initial.txt'), 'first\nsecond\n')
  git(dir, 'add', '.')
  commit(dir, 'initial commit')
  const sha = git(dir, 'rev-parse', 'HEAD').trim()
  git(dir, 'config', 'log.showRoot', 'false')
  const result = await call(gitRoutes(rtFor(dir)), 'git-commit', { sessionId: 's1', sha })
  assert.deepEqual(result.files, [{ path: 'initial.txt', added: 2, deleted: 0, binary: false }])
  assert.deepEqual(result.stats, { files: 1, insertions: 2, deletions: 0 })
})

test('a missing Git binary is reported as unavailable, not as a missing repository', { skip: process.platform === 'win32' }, async (t) => {
  const dir = tempRepo(t, 'missing-git')
  const emptyBin = join(dir, 'empty-bin')
  mkdirSync(emptyBin)
  const previousPath = process.env.PATH
  process.env.PATH = emptyBin
  try {
    const error = await failure(call(gitRoutes(rtFor(dir)), 'git-repo', { sessionId: 's1' }))
    assert.equal(error?.code, 'bot/unavailable')
    assert.match(error?.message, /Git is not installed or not on PATH/)
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  }
})

test('uppercase .git/REFS and .git/OBJECTS and top-level hex symrefs are fenced across platforms', async (t) => {
  const outside = tempRepo(t, 'upper-outside')
  writeFileSync(join(outside, 'secret.txt'), 'secret\n')
  git(outside, 'add', 'secret.txt')
  commit(outside, 'outside secret')

  // 1. Uppercase `.git/REFS` loose symref chaining through skipped `.git/logs/`.
  const refsRepo = tempRepo(t, 'upper-refs')
  writeFileSync(join(refsRepo, 'a.txt'), 'a\n')
  git(refsRepo, 'add', 'a.txt')
  commit(refsRepo, 'init')
  mkdirSync(join(refsRepo, '.git', 'logs'), { recursive: true })
  writeFileSync(join(refsRepo, '.git', 'logs', 'bridge'), 'ref: ../../../outside\n')
  if (process.platform === 'win32' || process.platform === 'darwin') {
    renameSync(join(refsRepo, '.git', 'refs'), join(refsRepo, '.git', 'refs_tmp'))
    renameSync(join(refsRepo, '.git', 'refs_tmp'), join(refsRepo, '.git', 'REFS'))
  } else {
    mkdirSync(join(refsRepo, '.git', 'REFS', 'heads'), { recursive: true })
  }
  writeFileSync(join(refsRepo, '.git', 'REFS', 'heads', 'pwn'), 'ref: logs/bridge\n')
  const refsRoutes = gitRoutes(rtFor(refsRepo))
  assert.equal((await failure(call(refsRoutes, 'git-repo', { sessionId: 's1' })))?.code, 'bot/refused')
  assert.equal((await failure(call(refsRoutes, 'git-log', { sessionId: 's1' })))?.code, 'bot/refused')

  // 2. Uppercase `.git/OBJECTS` with outside alternates.
  const objRepo = tempRepo(t, 'upper-objects')
  writeFileSync(join(objRepo, 'a.txt'), 'a\n')
  git(objRepo, 'add', 'a.txt')
  commit(objRepo, 'init')
  if (process.platform === 'win32' || process.platform === 'darwin') {
    renameSync(join(objRepo, '.git', 'objects'), join(objRepo, '.git', 'objects_tmp'))
    renameSync(join(objRepo, '.git', 'objects_tmp'), join(objRepo, '.git', 'OBJECTS'))
  } else {
    mkdirSync(join(objRepo, '.git', 'OBJECTS', 'info'), { recursive: true })
  }
  mkdirSync(join(objRepo, '.git', 'OBJECTS', 'info'), { recursive: true })
  writeFileSync(join(objRepo, '.git', 'OBJECTS', 'info', 'alternates'), `${join(outside, '.git', 'objects')}\n`)
  const objRoutes = gitRoutes(rtFor(objRepo))
  assert.equal((await failure(call(objRoutes, 'git-repo', { sessionId: 's1' })))?.code, 'bot/refused')

  // 3. Top-level hex symref `.git/deadbeef` targeting skipped `.git/logs/` on git-commit.
  const hexRepo = tempRepo(t, 'top-hex-symref')
  writeFileSync(join(hexRepo, 'a.txt'), 'a\n')
  git(hexRepo, 'add', 'a.txt')
  commit(hexRepo, 'init')
  mkdirSync(join(hexRepo, '.git', 'logs'), { recursive: true })
  writeFileSync(join(hexRepo, '.git', 'logs', 'bridge'), 'ref: ../../../outside\n')
  writeFileSync(join(hexRepo, '.git', 'deadbeef'), 'ref: logs/bridge\n')
  const hexRoutes = gitRoutes(rtFor(hexRepo))
  assert.equal((await failure(call(hexRoutes, 'git-commit', { sessionId: 's1', sha: 'deadbeef' })))?.code, 'bot/refused')
  assert.equal((await failure(call(hexRoutes, 'git-repo', { sessionId: 's1' })))?.code, 'bot/refused')
})

test('uppercase .git/REFS and top-level hex symref into symlinked .git/logs/ are refused pre-spawn', { skip: process.platform === 'win32' }, async (t) => {
  const outside = tempRepo(t, 'upper-symlink-outside')
  writeFileSync(join(outside, 's.txt'), 'secret\n')
  git(outside, 'add', 's.txt')
  commit(outside, 'outside secret')

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-upper-sym-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  const refsRepo = join(workspace, 'refs-repo')
  mkdirSync(refsRepo)
  git(refsRepo, 'init', '-q', '-b', 'main')
  mkdirSync(join(refsRepo, '.git', 'logs'), { recursive: true })
  symlinkSync(join(outside, '.git', 'refs', 'heads', 'main'), join(refsRepo, '.git', 'logs', 'escape'))
  if (process.platform === 'darwin') {
    renameSync(join(refsRepo, '.git', 'refs'), join(refsRepo, '.git', 'refs_tmp'))
    renameSync(join(refsRepo, '.git', 'refs_tmp'), join(refsRepo, '.git', 'REFS'))
  } else {
    mkdirSync(join(refsRepo, '.git', 'REFS', 'heads'), { recursive: true })
  }
  writeFileSync(join(refsRepo, '.git', 'REFS', 'heads', 'leaked'), 'ref: logs/escape\n')

  const hexRepo = join(workspace, 'hex-repo')
  mkdirSync(hexRepo)
  git(hexRepo, 'init', '-q', '-b', 'main')
  mkdirSync(join(hexRepo, '.git', 'logs'), { recursive: true })
  symlinkSync(join(outside, '.git', 'refs', 'heads', 'main'), join(hexRepo, '.git', 'logs', 'escape'))
  writeFileSync(join(hexRepo, '.git', 'deadbeef'), 'ref: logs/escape\n')

  const spawnMarker = join(workspace, 'git-spawned.marker')
  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const routes = gitRoutes(rtFor(workspace))
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'refs-repo' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', path: 'refs-repo' })))?.code, 'bot/refused')
    assert.equal((await failure(call(routes, 'git-commit', { sessionId: 's1', path: 'hex-repo', sha: 'deadbeef' })))?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git subprocess must NOT spawn on uppercase REFS or top-level hex symref escapes')
  })
})

test('git endpoints reject a non-string path parameter with bot/invalid instead of falling back to primary folder', async () => {
  const routes = gitRoutes(rtFor(REPO))
  for (const badPath of [123, {}, ['nested']]) {
    const error = await failure(call(routes, 'git-repo', { sessionId: 's1', path: badPath }))
    assert.equal(error?.code, 'bot/invalid', String(JSON.stringify(badPath)))
  }
})

test('withinRoot normalizes Windows forward slashes for drive roots, UNC shares, and nested repos', () => {
  assert.equal(withinRoot('X:/', 'X:\\', 'win32'), true)
  assert.equal(withinRoot('X:/repo', 'X:\\', 'win32'), true)
  assert.equal(withinRoot('X:', 'X:\\', 'win32'), false)
  assert.equal(withinRoot('X:relative', 'X:\\', 'win32'), false)
  assert.equal(withinRoot('//server/share', '\\\\server\\share', 'win32'), true)
  assert.equal(withinRoot('\\\\server\\share\\', '\\\\server\\share', 'win32'), true)
  assert.equal(withinRoot('//server/share/team/repo', '\\\\server\\share', 'win32'), true)
  assert.equal(withinRoot('//server/share2', '\\\\server\\share', 'win32'), false)
  assert.equal(withinRoot('C:/Work/Project/repo', 'C:\\work\\project', 'win32'), true)
  assert.equal(withinRoot('C:/Work/Project2', 'C:\\work\\project', 'win32'), false)
})

test('.git/lfs is skipped during store crawl while top-level .git/lfs symlinks and symrefs into lfs/ are refused', async (t) => {
  const outside = tempRepo(t, 'lfs-outside')
  writeFileSync(join(outside, 'secret.txt'), 'secret\n')
  git(outside, 'add', 'secret.txt')
  commit(outside, 'outside')

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-lfs-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  // Benign repo with deep .git/lfs/objects directory tree succeeds (even with a nested symlink).
  const benign = join(workspace, 'benign')
  mkdirSync(benign)
  git(benign, 'init', '-q', '-b', 'main')
  writeFileSync(join(benign, 'a.txt'), 'ok\n')
  git(benign, 'add', 'a.txt')
  commit(benign, 'ok')
  mkdirSync(join(benign, '.git', 'lfs', 'objects', 'ab', 'cd'), { recursive: true })
  if (process.platform === 'win32') {
    symlinkSync(outside, join(benign, '.git', 'lfs', 'objects', 'ab', 'cd', 'link'), 'junction')
  } else {
    symlinkSync(join(outside, 'secret.txt'), join(benign, '.git', 'lfs', 'objects', 'ab', 'cd', 'link'))
  }
  const repo = await call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'benign' })
  assert.equal(repo.root, benign)

  // Top-level .git/lfs symlink pointing outside must still be refused.
  const evilLink = join(workspace, 'evil-lfs-link')
  mkdirSync(evilLink)
  git(evilLink, 'init', '-q', '-b', 'main')
  symlinkSync(outside, join(evilLink, '.git', 'lfs'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal((await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'evil-lfs-link' })))?.code, 'bot/refused')

  if (process.platform !== 'win32') {
    // Symref targeting lfs/escape pointing outside must still be refused pre-spawn.
    const evilSymref = join(workspace, 'evil-lfs-symref')
    mkdirSync(evilSymref)
    git(evilSymref, 'init', '-q', '-b', 'main')
    mkdirSync(join(evilSymref, '.git', 'lfs'), { recursive: true })
    symlinkSync(join(outside, '.git', 'refs', 'heads', 'main'), join(evilSymref, '.git', 'lfs', 'escape'))
    writeFileSync(join(evilSymref, '.git', 'refs', 'heads', 'sneaky'), 'ref: lfs/escape\n')
    assert.equal((await failure(call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'evil-lfs-symref' })))?.code, 'bot/refused')
  }
})

test('git-log rejects NUL bytes in q and author filters with bot/invalid', async () => {
  const routes = gitRoutes(rtFor(REPO))
  assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', q: 'foo\0bar' })))?.code, 'bot/invalid')
  assert.equal((await failure(call(routes, 'git-log', { sessionId: 's1', author: 'ann\0bob' })))?.code, 'bot/invalid')
})

test('git-log q searches commit messages (subject and body) case-insensitively', async () => {
  const routes = gitRoutes(rtFor(REPO))
  const byBody = await call(routes, 'git-log', { sessionId: 's1', q: 'body line one' })
  assert.deepEqual(byBody.commits.map(c => c.subject), ['second commit'])
})

test('git-repo ignores status.branch=true and reports clean repositories as clean', async (t) => {
  const dir = tempRepo(t, 'status-branch')
  writeFileSync(join(dir, 'a.txt'), 'clean\n')
  git(dir, 'add', 'a.txt')
  commit(dir, 'init')
  git(dir, 'config', 'status.branch', 'true')

  const repo = await call(gitRoutes(rtFor(dir)), 'git-repo', { sessionId: 's1' })
  assert.deepEqual(repo.status, { clean: true, entries: [] })
  assert.equal(repo.counts.changed, 0)
})

test('git-log resolves a branch literally named all and treats omitted ref as --all', async (t) => {
  const dir = tempRepo(t, 'branch-named-all')
  writeFileSync(join(dir, 'a.txt'), 'base\n')
  git(dir, 'add', 'a.txt')
  commit(dir, 'base commit')
  git(dir, 'branch', 'all')
  writeFileSync(join(dir, 'b.txt'), 'main only\n')
  git(dir, 'add', 'b.txt')
  commit(dir, 'main only commit')

  const routes = gitRoutes(rtFor(dir))
  const allRefs = await call(routes, 'git-log', { sessionId: 's1' })
  assert.equal(allRefs.ref, 'all')
  assert.deepEqual(allRefs.commits.map(c => c.subject), ['main only commit', 'base commit'])

  const branchAll = await call(routes, 'git-log', { sessionId: 's1', ref: 'all' })
  assert.equal(branchAll.ref, 'all')
  assert.deepEqual(branchAll.commits.map(c => c.subject), ['base commit'])
})

test('git-log detects ambiguity between refs/<ref> (e.g. refs/stash) and refs/heads/<ref>', async (t) => {
  const dir = tempRepo(t, 'short-ref-stash')
  writeFileSync(join(dir, 'a.txt'), 'v1\n')
  git(dir, 'add', 'a.txt')
  commit(dir, 'branch commit')
  const firstSha = git(dir, 'rev-parse', 'HEAD').trim()
  git(dir, 'branch', 'stash')
  writeFileSync(join(dir, 'b.txt'), 'v2\n')
  git(dir, 'add', 'b.txt')
  commit(dir, 'stash ref commit')
  const secondSha = git(dir, 'rev-parse', 'HEAD').trim()
  git(dir, 'update-ref', 'refs/stash', secondSha)

  const routes = gitRoutes(rtFor(dir))
  const ambiguous = await failure(call(routes, 'git-log', { sessionId: 's1', ref: 'stash' }))
  assert.equal(ambiguous?.code, 'bot/invalid')
  assert.match(ambiguous.message, /ambiguous/)

  const fromStash = await call(routes, 'git-log', { sessionId: 's1', ref: 'refs/stash' })
  assert.equal(fromStash.commits[0].sha, secondSha)
  const fromBranch = await call(routes, 'git-log', { sessionId: 's1', ref: 'refs/heads/stash' })
  assert.equal(fromBranch.commits[0].sha, firstSha)
})

test('git-commit preserves first-line indentation in commit body and returns bot/not-found for non-commit objects', async (t) => {
  const dir = tempRepo(t, 'indented-body')
  writeFileSync(join(dir, 'a.txt'), 'hello\n')
  git(dir, 'add', 'a.txt')
  commit(dir, 'fix: indented\n\n    indented code line\n\tsecond tabbed line\n')
  const sha = git(dir, 'rev-parse', 'HEAD').trim()
  const blobSha = git(dir, 'rev-parse', 'HEAD:a.txt').trim()

  const routes = gitRoutes(rtFor(dir))
  const detail = await call(routes, 'git-commit', { sessionId: 's1', sha })
  assert.equal(detail.body, '    indented code line\n\tsecond tabbed line')

  const nonCommit = await failure(call(routes, 'git-commit', { sessionId: 's1', sha: blobSha }))
  assert.equal(nonCommit?.code, 'bot/not-found')
})

test('branch and tag names with leading/trailing Unicode whitespace (U+00A0) stay consistent across endpoints', async (t) => {
  const dir = tempRepo(t, 'nbsp-refs')
  writeFileSync(join(dir, 'a.txt'), 'hi\n')
  git(dir, 'add', 'a.txt')
  commit(dir, 'init')
  const sha = git(dir, 'rev-parse', 'HEAD').trim()
  const nbspBranch = '\u00a0nbsp-branch\u00a0'
  const nbspTag = '\u00a0nbsp-tag\u00a0'
  git(dir, 'checkout', '-q', '-b', nbspBranch)
  git(dir, 'tag', nbspTag)

  const routes = gitRoutes(rtFor(dir))
  const repo = await call(routes, 'git-repo', { sessionId: 's1' })
  assert.equal(repo.head.branch, nbspBranch)
  assert.ok(repo.branches.some(b => b.name === nbspBranch && b.current))
  assert.ok(repo.tags.includes(nbspTag))

  const log = await call(routes, 'git-log', { sessionId: 's1', ref: nbspBranch })
  assert.equal(log.commits.length, 1)
  assert.ok(log.commits[0].refs.branches.includes(nbspBranch))
  assert.ok(log.commits[0].refs.tags.includes(nbspTag))

  const detail = await call(routes, 'git-commit', { sessionId: 's1', sha })
  assert.ok(detail.branches.includes(nbspBranch))
  assert.ok(detail.tags.includes(nbspTag))
})

test('corrupt packed-refs propagates as bot/refused instead of silently returning empty history', async (t) => {
  const dir = tempRepo(t, 'corrupt-packed-refs')
  writeFileSync(join(dir, 'a.txt'), 'hi\n')
  git(dir, 'add', 'a.txt')
  commit(dir, 'init')
  git(dir, 'pack-refs', '--all')
  writeFileSync(join(dir, '.git', 'packed-refs'), 'corrupt-line-not-a-valid-sha refs/heads/main\n')

  const routes = gitRoutes(rtFor(dir))
  const err = await failure(call(routes, 'git-log', { sessionId: 's1' }))
  assert.equal(err?.code, 'bot/refused')
})

test('POSIX directories with trailing spaces are not truncated by trim()', { skip: process.platform === 'win32' }, async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-space-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  const plainDir = join(workspace, 'repo')
  const spaceDir = join(workspace, 'repo ')
  for (const [d, msg] of [[plainDir, 'plain commit'], [spaceDir, 'trailing space commit']]) {
    mkdirSync(d)
    git(d, 'init', '-q', '-b', 'main')
    writeFileSync(join(d, 'f.txt'), `${msg}\n`)
    git(d, 'add', 'f.txt')
    commit(d, msg)
  }

  const routes = gitRoutes(rtFor(workspace))
  const spaced = await call(routes, 'git-repo', { sessionId: 's1', path: 'repo ' })
  assert.equal(spaced.root, spaceDir)
  const spacedLog = await call(routes, 'git-log', { sessionId: 's1', path: 'repo ' })
  assert.equal(spacedLog.commits[0].subject, 'trailing space commit')

  // When the workspace root itself ends with a space, rev-parse --show-toplevel keeps it intact.
  const direct = await call(gitRoutes(rtFor(spaceDir)), 'git-repo', { sessionId: 's1' })
  assert.equal(direct.root, spaceDir)
})

test('real git exit-128 errors (e.g. safe.directory) propagate as bot/refused and failing parallel calls abort siblings', { skip: process.platform === 'win32' }, async (t) => {
  const dir = tempRepo(t, 'git-errors-parallel')
  writeFileSync(join(dir, 'a.txt'), 'hi\n')
  git(dir, 'add', 'a.txt')
  commit(dir, 'init')
  const sha = git(dir, 'rev-parse', 'HEAD').trim()

  // 1. Exit 128 dubious ownership in rev-parse --show-toplevel -> bot/refused (not bot/not-found).
  await withFakeGitInPath(t, '#!/bin/sh\necho "fatal: detected dubious ownership in repository" >&2\nexit 128\n', async () => {
    const err = await failure(call(gitRoutes(rtFor(dir)), 'git-repo', { sessionId: 's1' }))
    assert.equal(err?.code, 'bot/refused')
  })

  // 2. Exit 128 in rev-parse --verify for git-commit -> bot/refused (not bot/not-found).
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  await withFakeGitInPath(t, `#!/bin/sh
case "$*" in
  *"rev-parse --verify --quiet ${sha}^{commit}"*)
    echo "fatal: unable to read object store" >&2
    exit 128
    ;;
esac
exec "${realGit}" "$@"
`, async () => {
    const err = await failure(call(gitRoutes(rtFor(dir)), 'git-commit', { sessionId: 's1', sha }))
    assert.equal(err?.code, 'bot/refused')
  })

  // 3. Failing status in git-repo immediately aborts slow sibling rev-list subprocess.
  const siblingExited = join(dir, 'sibling-killed.marker')
  await withFakeGitInPath(t, `#!/bin/sh
case "$*" in
  *" rev-list "*)
    trap 'echo killed > ${JSON.stringify(siblingExited)}; exit 143' TERM
    sleep 30 &
    wait $!
    exit 0
    ;;
  *" status "*)
    echo "fatal: index corrupt" >&2
    exit 128
    ;;
esac
exec "${realGit}" "$@"
`, async () => {
    const started = Date.now()
    const err = await failure(call(gitRoutes(rtFor(dir)), 'git-repo', { sessionId: 's1' }))
    assert.equal(err?.code, 'bot/refused')
    assert.ok(Date.now() - started < 5000, 'git-repo must reject immediately without waiting for slow sibling')
    // Give the aborted sibling a brief moment to run its TERM trap.
    for (let i = 0; i < 20 && !existsSync(siblingExited); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(existsSync(siblingExited), true, 'slow sibling rev-list process must be aborted on failure')
  })
})

test('dormant Classic session resolves saved workingDirectory projection over creation-time header.cwd', async (t) => {
  const frontend = tempRepo(t, 'classic-frontend')
  writeFileSync(join(frontend, 'fe.txt'), 'fe\n')
  git(frontend, 'add', 'fe.txt')
  commit(frontend, 'frontend commit')

  const backend = tempRepo(t, 'classic-backend')
  writeFileSync(join(backend, 'be.txt'), 'be\n')
  git(backend, 'add', 'be.txt')
  commit(backend, 'backend commit')

  let disposed = 0
  let observeCalls = 0
  const fakeRt = {
    load: async () => {},
    real: async p => realpathSync(p),
    agentOf: id => (id === 'classic-dormant' ? { id } : undefined),
    resolveWorkspaceRoots: async () => [{ path: frontend, primary: true }],
    ctx: {
      sessions: { get: () => undefined },
      get: name => (
        name === 'agents' ? new Map()
          : name === 'sessionQuery' ? {
            observeSession: async (id, opts) => {
              observeCalls += 1
              assert.equal(id, 'classic-dormant')
              assert.equal(opts?.projectionMode, 'all')
              return {
                header: { id, cwd: frontend },
                projections: { values: { workingDirectory: backend } },
                [Symbol.dispose]() { disposed += 1 },
              }
            },
          }
            : name === 'sessionPersistence' ? {
              list: async () => [{ header: { id: 'classic-dormant', cwd: frontend } }],
            }
              : undefined
      ),
    },
  }

  const routes = gitRoutes(fakeRt)
  const repo = await call(routes, 'git-repo', { sessionId: 'classic-dormant' })
  assert.equal(repo.root, backend)
  assert.equal(observeCalls, 1)
  assert.equal(disposed, 1)

  const log = await call(routes, 'git-log', { sessionId: 'classic-dormant' })
  assert.equal(log.commits[0].subject, 'backend commit')
})

test('main-worktree/ and worktrees/<name>/ pseudoref symrefs into skipped subdirs are refused pre-spawn with zero git spawns', { skip: process.platform === 'win32' }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-wtref-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

  const outside = join(base, 'outside-secret-ref')
  const workspace = join(base, 'ws')
  const repo = join(workspace, 'repo')
  const wt = join(workspace, 'wt1')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'hi\n')
  git(repo, 'add', 'a.txt')
  commit(repo, 'init')
  const sha = git(repo, 'rev-parse', 'HEAD').trim()
  writeFileSync(outside, `${sha}\n`)
  git(repo, 'worktree', 'add', '-q', '-b', 'wtb', wt)

  symlinkSync(outside, join(repo, '.git', 'logs', 'escape'))
  const spawnMarker = join(base, 'git-spawned')

  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const routes = gitRoutes(rtFor(workspace))

    // 1. Top-level GIT_NON_REF_FILES pseudoref (`AUTO_MERGE` / `COMMIT_EDITMSG`) + `main-worktree/`.
    writeFileSync(join(repo, '.git', 'AUTO_MERGE'), 'ref: logs/escape\n')
    const errMain = await failure(call(routes, 'git-log', { sessionId: 's1', path: 'repo', ref: 'main-worktree/AUTO_MERGE' }))
    assert.equal(errMain?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git must not spawn on main-worktree/AUTO_MERGE escape')
    const errRepo = await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'repo' }))
    assert.equal(errRepo?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git must not spawn when top-level AUTO_MERGE is an escaping symref')
    rmSync(join(repo, '.git', 'AUTO_MERGE'))

    writeFileSync(join(repo, '.git', 'COMMIT_EDITMSG'), 'ref: logs/escape\n')
    const errCommitMsg = await failure(call(routes, 'git-log', { sessionId: 's1', path: 'repo', ref: 'main-worktree/COMMIT_EDITMSG' }))
    assert.equal(errCommitMsg?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git must not spawn on main-worktree/COMMIT_EDITMSG escape')
    rmSync(join(repo, '.git', 'COMMIT_EDITMSG'))

    // 2. Sibling worktree pseudoref inside skipped `.git/worktrees/<wt>/` via `worktrees/<wt>/<ref>`.
    writeFileSync(join(repo, '.git', 'worktrees', 'wt1', 'MY_PSEUDO'), 'ref: logs/escape\n')
    const errWtRef = await failure(call(routes, 'git-log', { sessionId: 's1', path: 'repo', ref: 'worktrees/wt1/MY_PSEUDO' }))
    assert.equal(errWtRef?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git must not spawn on worktrees/<wt>/<pseudoref> escape')

    // 3. Loose ref chaining into `worktrees/<wt>/MY_PSEUDO` must also fail pre-spawn even without `ref`.
    writeFileSync(join(repo, '.git', 'refs', 'heads', 'chain-wt'), 'ref: worktrees/wt1/MY_PSEUDO\n')
    const errChainWt = await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'repo' }))
    assert.equal(errChainWt?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git must not spawn on refs/heads -> worktrees/<wt>/MY_PSEUDO chain')
    rmSync(join(repo, '.git', 'refs', 'heads', 'chain-wt'))
    rmSync(join(repo, '.git', 'worktrees', 'wt1', 'MY_PSEUDO'))

    // 4. Sibling worktree local escaping symlink under `.git/worktrees/wt1/logs/wt-escape`.
    mkdirSync(join(repo, '.git', 'worktrees', 'wt1', 'logs'), { recursive: true })
    symlinkSync(outside, join(repo, '.git', 'worktrees', 'wt1', 'logs', 'wt-escape'))
    writeFileSync(join(repo, '.git', 'worktrees', 'wt1', 'LOCAL_PSEUDO'), 'ref: logs/wt-escape\n')
    const errWtLocal = await failure(call(routes, 'git-log', { sessionId: 's1', path: 'repo', ref: 'worktrees/wt1/LOCAL_PSEUDO' }))
    assert.equal(errWtLocal?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git must not spawn when worktrees/<wt> symref escapes via worktree logs/')
  })
})

test('DT_UNKNOWN readdir entries fall back to lstat so store scanning never fails open', { skip: process.platform === 'win32' }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-dtunk-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

  const outside = join(base, 'outside-secret')
  writeFileSync(outside, 'secret\n')
  const workspace = join(base, 'ws')
  const repo = join(workspace, 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'hi\n')
  git(repo, 'add', 'a.txt')
  commit(repo, 'dt-unknown init')

  // Wrap readdir so every Dirent reports DT_UNKNOWN (all type predicates return false).
  const dtUnknownReaddir = async (dir, opts) => {
    const raw = await readdir(dir, opts)
    return raw.map(entry => ({
      name: entry.name,
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
    }))
  }

  // 1. Clean repository works with DT_UNKNOWN dirents.
  const okRoutes = gitRoutes(rtFor(workspace), { readdir: dtUnknownReaddir })
  const cleanInfo = await call(okRoutes, 'git-repo', { sessionId: 's1', path: 'repo' })
  assert.equal(cleanInfo.root, repo)
  assert.equal(cleanInfo.counts.commits, 1)

  const spawnMarker = join(base, 'git-spawned')
  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const routes = gitRoutes(rtFor(workspace), { readdir: dtUnknownReaddir })

    // 2. Top-level symlink under `.git/` hidden behind DT_UNKNOWN is still refused pre-spawn.
    symlinkSync(outside, join(repo, '.git', 'EVIL_LINK'))
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'repo' })))?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git must not spawn on DT_UNKNOWN top-level symlink')
    rmSync(join(repo, '.git', 'EVIL_LINK'))

    // 3. Symlink inside `.git/objects/` hidden behind DT_UNKNOWN is still refused pre-spawn.
    mkdirSync(join(repo, '.git', 'objects', 'ab'), { recursive: true })
    symlinkSync(outside, join(repo, '.git', 'objects', 'ab', 'cd'))
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'repo' })))?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git must not spawn on DT_UNKNOWN objects/ symlink')
    rmSync(join(repo, '.git', 'objects', 'ab', 'cd'))

    // 4. Escaping symref inside `.git/refs/` hidden behind DT_UNKNOWN is still refused pre-spawn.
    symlinkSync(outside, join(repo, '.git', 'logs', 'escape'))
    writeFileSync(join(repo, '.git', 'refs', 'heads', 'bad-sym'), 'ref: logs/escape\n')
    assert.equal((await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'repo' })))?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git must not spawn on DT_UNKNOWN refs/ symref')
    rmSync(join(repo, '.git', 'refs', 'heads', 'bad-sym'))
    rmSync(join(repo, '.git', 'logs', 'escape'))

    // 5. Unexpected lstat error on a DT_UNKNOWN entry fails closed as bot/refused.
    const failingRoutes = gitRoutes(rtFor(workspace), {
      readdir: dtUnknownReaddir,
      lstat: async (target) => {
        if (target.endsWith('/HEAD')) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        }
        return await lstat(target)
      },
    })
    assert.equal((await failure(call(failingRoutes, 'git-repo', { sessionId: 's1', path: 'repo' })))?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git must not spawn when DT_UNKNOWN lstat fails with EACCES')
  })
})

test('bare-repository linked worktree works across git-repo, git-log, and git-commit and passes --work-tree to rev-parse', { skip: process.platform === 'win32' }, async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-barewt-')))
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }))

  const seed = join(workspace, 'seed')
  const bare = join(workspace, 'repo.git')
  const mainWt = join(workspace, 'main')
  mkdirSync(seed)
  git(seed, 'init', '-q', '-b', 'main')
  writeFileSync(join(seed, 'app.txt'), 'hello\n')
  git(seed, 'add', 'app.txt')
  commit(seed, 'bare worktree commit')
  git(workspace, 'clone', '-q', '--bare', seed, bare)
  rmSync(seed, { recursive: true, force: true })
  git(bare, 'worktree', 'add', '-q', mainWt, 'main')
  mkdirSync(join(mainWt, 'nested', 'dir'), { recursive: true })
  const sha = git(mainWt, 'rev-parse', 'HEAD').trim()

  const routes = gitRoutes(rtFor(workspace))
  const repoInfo = await call(routes, 'git-repo', { sessionId: 's1', path: 'main' })
  assert.equal(repoInfo.root, mainWt)
  assert.equal(repoInfo.head.branch, 'main')
  assert.equal(repoInfo.counts.commits, 1)

  const subInfo = await call(routes, 'git-repo', { sessionId: 's1', path: 'main/nested/dir' })
  assert.equal(subInfo.root, mainWt)

  const logInfo = await call(routes, 'git-log', { sessionId: 's1', path: 'main' })
  assert.equal(logInfo.commits[0].subject, 'bare worktree commit')

  const commitInfo = await call(routes, 'git-commit', { sessionId: 's1', path: 'main', sha })
  assert.equal(commitInfo.sha, sha)
  assert.equal(commitInfo.subject, 'bare worktree commit')

  // Simulate older Git (<2.48) where `rev-parse --show-toplevel` on a bare-repo linked
  // worktree fails exit 128 unless `--work-tree=` is passed alongside `--git-dir=`.
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  await withFakeGitInPath(t, `#!/bin/sh
case "$*" in
  *" rev-parse --show-toplevel"*)
    case "$*" in
      *"--work-tree="*) ;;
      *)
        echo "fatal: this operation must be run in a work tree" >&2
        exit 128
        ;;
    esac
    ;;
esac
exec "${realGit}" "$@"
`, async () => {
    const strictInfo = await call(routes, 'git-repo', { sessionId: 's1', path: 'main/nested/dir' })
    assert.equal(strictInfo.root, mainWt)
    assert.equal(strictInfo.head.sha, sha)
  })
})

test('Windows expandGitConfigPath matches Git for Windows HOME precedence and fails closed on non-Windows HOME', async (t) => {
  // 1. HOME overrides USERPROFILE and HOMEDRIVE+HOMEPATH, matching Git for Windows.
  assert.equal(
    expandGitConfigPath('~/proj/repo/sub.cfg', 'C:\\Work\\Profile\\proj\\repo\\.git', 'win32', {
      USERPROFILE: 'C:\\Work\\Profile',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\Work\\DriveHome',
      HOME: 'C:\\OtherHome',
    }),
    'C:\\OtherHome\\proj\\repo\\sub.cfg',
  )
  // 2. Falls back to HOMEDRIVE+HOMEPATH when HOME is unset.
  assert.equal(
    expandGitConfigPath('~/sub.cfg', 'C:\\Work\\repo\\.git', 'win32', {
      HOMEDRIVE: 'D:',
      HOMEPATH: '\\TeamHome',
      USERPROFILE: 'C:\\Work\\Profile',
    }),
    'D:\\TeamHome\\sub.cfg',
  )
  // 3. Falls back to USERPROFILE when neither HOME nor HOMEDRIVE+HOMEPATH is set.
  assert.equal(
    expandGitConfigPath('~/sub.cfg', 'C:\\Work\\repo\\.git', 'win32', {
      USERPROFILE: 'C:\\Work\\Profile',
    }),
    'C:\\Work\\Profile\\sub.cfg',
  )
  // 4. Fails closed on MSYS2 POSIX-style HOME or device namespace HOME on Windows.
  assert.throws(
    () => expandGitConfigPath('~/sub.cfg', 'C:\\Work\\repo\\.git', 'win32', { HOME: '/c/OtherHome' }),
    err => err?.code === 'bot/refused',
  )
  assert.throws(
    () => expandGitConfigPath('~/sub.cfg', 'C:\\Work\\repo\\.git', 'win32', { HOME: '\\\\?\\C:\\OtherHome' }),
    err => err?.code === 'bot/refused',
  )

  // 5. End-to-end pre-fence check: ~/ include resolving under HOME outside workspace is
  // refused pre-spawn even when USERPROFILE matches the workspace root.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-winhome-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const repo = join(base, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, '.git', 'config'), '[core]\n\tbare = false\n[include]\n\tpath = ~/proj/repo/sub.cfg\n')
  const spawnMarker = join(base, 'git-spawned')
  const winRoutes = gitRoutes(rtFor(base), {
    platform: 'win32',
    env: { USERPROFILE: 'C:\\Work\\Profile', HOME: 'C:\\OtherHome' },
  })
  if (process.platform !== 'win32') {
    await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
      const err = await failure(call(winRoutes, 'git-repo', { sessionId: 's1', path: 'repo' }))
      assert.equal(err?.code, 'bot/refused')
      assert.equal(existsSync(spawnMarker), false, 'git must not spawn when Windows HOME ~/ include escapes root')
    })
  } else {
    const err = await failure(call(winRoutes, 'git-repo', { sessionId: 's1', path: 'repo' }))
    assert.equal(err?.code, 'bot/refused')
  }
})

test('linked worktree pre-fence validates commonDir/config relative core.worktree against activeGitDir as well as commonDir', { skip: process.platform === 'win32' }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-wtcfg-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

  const workspace = join(base, 'ws')
  const wt = join(workspace, 'wt')
  const metaWt = join(workspace, 'meta', 'wt')
  const common = join(workspace, 'a', 'b', 'c', 'common')
  mkdirSync(wt, { recursive: true })
  mkdirSync(metaWt, { recursive: true })
  mkdirSync(join(workspace, 'a', 'b', 'c'), { recursive: true })

  // Build a valid git store in `common` and link `wt` -> `meta/wt` -> `common`.
  const seed = join(base, 'seed')
  mkdirSync(seed)
  git(seed, 'init', '-q', '-b', 'main')
  writeFileSync(join(seed, 'f.txt'), 'ok\n')
  git(seed, 'add', 'f.txt')
  commit(seed, 'seed')
  renameSync(join(seed, '.git'), common)
  rmSync(seed, { recursive: true, force: true })

  writeFileSync(join(metaWt, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(metaWt, 'commondir'), '../../a/b/c/common\n')
  writeFileSync(join(metaWt, 'gitdir'), `${join(wt, '.git')}\n`)
  writeFileSync(join(wt, '.git'), `gitdir: ${metaWt}\n`)

  // `../../..` stays inside `workspace` relative to `common` (`ws/a`), yet escapes
  // `workspace` relative to `activeGitDir` (`meta/wt` -> `base`). Must fail pre-spawn.
  writeFileSync(
    join(common, 'config'),
    '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tworktree = ../../..\n',
  )

  const spawnMarker = join(base, 'git-spawned')
  await withFakeGitInPath(t, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`, async () => {
    const routes = gitRoutes(rtFor(workspace))
    const err = await failure(call(routes, 'git-repo', { sessionId: 's1', path: 'wt' }))
    assert.equal(err?.code, 'bot/refused')
    assert.equal(existsSync(spawnMarker), false, 'git must not spawn when commonDir core.worktree escapes relative to activeGitDir')
  })

  // `../..` stays inside `workspace` relative to BOTH `meta/wt` (`ws`) and `common` (`ws/a/b`).
  writeFileSync(
    join(common, 'config'),
    '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tworktree = ../..\n',
  )
  const ok = await call(gitRoutes(rtFor(workspace)), 'git-repo', { sessionId: 's1', path: 'wt' })
  assert.equal(ok.counts.commits, 1)
})

test('repoOf rejects enclosing repos containing private Bot folders or protected data roots before spawning git', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-enclose-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

  const repo = join(base, 'projects')
  const secretBot = join(repo, 'secret-bot')
  const shellData = join(repo, 'shell-data')
  mkdirSync(secretBot, { recursive: true })
  mkdirSync(shellData, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'readme.txt'), 'hi\n')
  git(repo, 'add', 'readme.txt')
  commit(repo, 'ref: update dependencies')
  writeFileSync(join(repo, '.git', 'COMMIT_EDITMSG'), 'ref: update dependencies\n')

  // 1. A commit titled `ref: ...` in COMMIT_EDITMSG must not block ordinary reads.
  const okRepo = await call(gitRoutes(rtFor(repo)), 'git-repo', { sessionId: 's1' })
  assert.equal(okRepo.counts.commits, 1)

  // 2. Author filter matches case-insensitively even without `q`.
  const byAuthor = await call(gitRoutes(rtFor(repo)), 'git-log', { sessionId: 's1', author: 'ann author' })
  assert.equal(byAuthor.commits.length, 1)

  // 3. Enclosing repo containing a private Bot is refused via `privateOwnerOf(..., { search: true })`.
  const privateCalls = []
  const rtPrivate = {
    ...rtFor(repo),
    privateOwnerOf: async (target, opts) => {
      privateCalls.push({ target, opts })
      if (opts?.search === true && target === repo) return 'secret-bot'
      return undefined
    },
  }
  const errPrivate = await failure(call(gitRoutes(rtPrivate), 'git-repo', { sessionId: 's1' }))
  assert.equal(errPrivate?.code, 'bot/refused')
  assert.ok(privateCalls.some(c => c.target === repo && c.opts?.search === true))

  // 4. Enclosing repo containing a protected data root (rt.home / rt.dshHome / DS_BOT_SHELL_DATA) is refused,
  // even when a protected root path does not exist yet on disk (ENOENT on realpath).
  const rtHomeData = {
    ...rtFor(repo),
    home: join(repo, '.ds-bot-missing'),
  }
  const errHomeData = await failure(call(gitRoutes(rtHomeData), 'git-repo', { sessionId: 's1' }))
  assert.equal(errHomeData?.code, 'bot/refused')

  const errEnvData = await failure(call(gitRoutes(rtFor(repo), { env: { ...process.env, DS_BOT_SHELL_DATA: shellData } }), 'git-repo', { sessionId: 's1' }))
  assert.equal(errEnvData?.code, 'bot/refused')
})

test('unregistered default team workspace inside team data stays readable across git-repo, git-log, and git-commit', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-git-default-ws-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

  const teamHome = join(base, 'team-data')
  const dshHome = join(base, 'dsh-data')
  const defaultWs = join(teamHome, 'workspace')
  const repo = join(defaultWs, 'app')
  const secretSibling = join(teamHome, 'secrets-repo')
  mkdirSync(repo, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(secretSibling, { recursive: true })

  for (const dir of [repo, secretSibling, base]) {
    git(dir, 'init', '-q', '-b', 'main')
    writeFileSync(join(dir, 'note.txt'), 'ok\n')
    git(dir, 'add', 'note.txt')
    commit(dir, 'initial commit')
  }

  // Real production folders.js + workspace-panel.js guards with NO registered workspaceId:
  // `rt.guarded(repo)` is true (write guard requires registered workspace), while
  // `rt.isProtectedData(repo)` exempts the default team workspace for reads.
  let activeCwd = repo
  const rt = {
    ctx: {
      workspaceRegistry: { get: () => undefined },
      sessions: { get: id => (id === 'classic-1' ? { id, header: { id, cwd: activeCwd }, snapshotEvents: () => [] } : undefined) },
      get: () => undefined,
      on: () => () => {},
      scope: { dispose: () => {} },
    },
    state: { workspaceId: undefined, bots: [], rooms: [] },
    config: {},
    home: teamHome,
    dshHome,
    load: async () => {},
    selfOf: () => undefined,
    agentOf: id => (id === 'classic-1' ? { id } : undefined),
    botOf: () => undefined,
    roomOf: () => undefined,
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
  }
  installFolders(rt)
  installWorkspacePanel(rt)

  assert.equal(await rt.guarded(repo), true, 'write guard still blocks unregistered default workspace')
  assert.equal(await rt.isProtectedData(repo), false, 'read guard exempts unregistered default workspace')

  const routes = gitRoutes(rt)
  const repoInfo = await call(routes, 'git-repo', { sessionId: 'classic-1' })
  assert.equal(repoInfo.root, repo)
  assert.equal(repoInfo.counts.commits, 1)

  const logInfo = await call(routes, 'git-log', { sessionId: 'classic-1' })
  assert.equal(logInfo.commits.length, 1)

  const commitInfo = await call(routes, 'git-commit', { sessionId: 'classic-1', sha: logInfo.commits[0].sha })
  assert.equal(commitInfo.sha, logInfo.commits[0].sha)

  // Non-workspace sibling inside team data is still blocked by isProtectedData, and an
  // enclosing repo containing teamHome/dshHome is still blocked by enclosesProtectedData.
  const rtSibling = { ...rt, resolveWorkspaceRoots: async () => [{ path: secretSibling, name: 'secrets-repo', primary: true }] }
  const errSibling = await failure(call(gitRoutes(rtSibling), 'git-repo', { sessionId: 'classic-1' }))
  assert.equal(errSibling?.code, 'bot/refused')

  const rtEnclosing = { ...rt, resolveWorkspaceRoots: async () => [{ path: base, name: 'base', primary: true }] }
  const errEnclosing = await failure(call(gitRoutes(rtEnclosing), 'git-repo', { sessionId: 'classic-1' }))
  assert.equal(errEnclosing?.code, 'bot/refused')
})
