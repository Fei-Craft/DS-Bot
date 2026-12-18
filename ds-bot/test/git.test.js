import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { READ_ONLY_SUBCOMMANDS, gitRoutes } from '../src/host/git.js'

const ANN = { name: 'Ann Author', email: 'ann@example.com' }
const BOB = { name: 'Bob Builder', email: 'bob@example.com' }
const A_TEXT = 'one\ntwo\n'

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true })
const commit = (dir, message, author = ANN) => git(dir,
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
