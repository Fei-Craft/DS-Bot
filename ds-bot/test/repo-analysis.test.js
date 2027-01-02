import assert from 'node:assert/strict'
import { execFileSync, spawn as nodeSpawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { appendFileSync, chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { after, before, test } from 'node:test'
import { createRuntime } from '../index.js'
import { repoAnalysisInternalsOf, repoAnalysisRoutes } from '../src/host/repo-analysis.js'
import { fakeContext } from './fake-ctx.js'

// The repository x-ray endpoints through the real POST /api/bot channel, against a small
// real repository: discovery inside the Session's working root, the report's totals, a
// known hotspot and contributor share, the read views, the refusals, and the rule that
// nothing the plugin renders carries CJK text.

const gitMissing = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return false
  } catch {
    return true
  }
})()
const skip = gitMissing ? 'git is not installed' : false
// CJK ideographs and punctuation, kana, and fullwidth forms: none may reach a response.
const CJK = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/

const git = (root, args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' })

function commit(root, who, message, files) {
  for (const [rel, text] of Object.entries(files)) {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  const run = (...args) => execFileSync('git', [
    '-C', root,
    '-c', `user.name=${who.name}`,
    '-c', `user.email=${who.email}`,
    '-c', 'commit.gpgsign=false',
    ...args,
  ], { stdio: 'pipe' })
  run('add', '-A')
  run('commit', '-q', '--no-gpg-sign', '-m', message)
}

const ADA = { name: 'Ada', email: 'ada@example.test' }
const BOB = { name: 'Bob', email: 'bob@example.test' }

// Six commits by two people: src/hot.js is touched by five of them, one is a fix and one
// is a revert. The tree also carries the files the tech stack and the directory
// descriptions read. A second repository one level down proves discovery looks below the root.
let shared
let savedUmask
before(() => {
  // Normalize umask for test fixtures so tests behave identically on Linux runners with
  // user-private-group umask 0002; group-writable refusal is explicitly tested via chmod.
  if (process.platform !== 'win32' && typeof process.umask === 'function') savedUmask = process.umask(0o022)
  if (gitMissing) return
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-work-')))
  git(root, ['init', '-q', '-b', 'main'])
  commit(root, ADA, 'add the sources', {
    'src/hot.js': 'export const hot = 1\n',
    'src/cold.js': 'export const cold = 1\n',
    'package.json': '{"name":"demo","description":"Demo repository for the repository x-ray endpoints","dependencies":{"react":"^19.0.0"}}\n',
    Dockerfile: 'FROM node:22\n',
    '.github/workflows/ci.yml': 'name: ci\non: push\n',
    'README.md': '# Demo\n\nA small fixture repository for the repository x-ray endpoints.\n',
  })
  commit(root, ADA, 'tune hot', { 'src/hot.js': 'export const hot = 2\n' })
  commit(root, BOB, 'tune hot again', { 'src/hot.js': 'export const hot = 3\n' })
  commit(root, BOB, 'fix bug in hot', { 'src/hot.js': 'export const hot = 4\n' })
  commit(root, ADA, 'tune cold', { 'src/cold.js': 'export const cold = 2\n' })
  commit(root, ADA, 'revert: tune hot again', { 'src/hot.js': 'export const hot = 5\n' })
  const inner = join(root, 'inner')
  mkdirSync(inner, { recursive: true })
  git(inner, ['init', '-q', '-b', 'main'])
  commit(inner, ADA, 'inner start', { 'index.js': 'export default 1\n' })
  // A repository with no commits at all: it is still listed, so the panel can say so.
  const empty = join(root, 'empty')
  mkdirSync(empty, { recursive: true })
  git(empty, ['init', '-q', '-b', 'main'])
  // A repository whose own config would verify signatures, colour the output and expand merge
  // diffs: the analysis has to read it exactly as it reads a plain one.
  const configured = join(root, 'configured')
  mkdirSync(configured, { recursive: true })
  git(configured, ['init', '-q', '-b', 'main'])
  commit(configured, ADA, 'base', { 'src/a.js': 'export const a = 1\n' })
  git(configured, ['checkout', '-q', '-b', 'side'])
  commit(configured, BOB, 'side work', { 'src/side.js': 'export const side = 1\n' })
  git(configured, ['checkout', '-q', 'main'])
  commit(configured, ADA, 'main work', { 'src/a.js': 'export const a = 2\n' })
  git(configured, ['-c', `user.name=${ADA.name}`, '-c', `user.email=${ADA.email}`, 'merge', '--no-ff', '-q', '-m', 'merge side', 'side'])
  appendFileSync(join(configured, '.git', 'config'), '\n[log]\n\tshowSignature = true\n\tdiffMerges = first-parent\n[color]\n\tui = always\n\tdiff = always\n')
  // A repository outside the working root, and three ways a directory inside it could point at
  // one: a `gitdir:` file, a linked worktree, and a symlinked `.git` entry.
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-outside-')))
  git(outside, ['init', '-q', '-b', 'main'])
  commit(outside, ADA, 'outside work', { 'secret-outside.js': 'export const secret = 1\n' })
  const linked = join(root, 'linked')
  mkdirSync(linked, { recursive: true })
  writeFileSync(join(linked, '.git'), `gitdir: ${join(outside, '.git').split(sep).join('/')}\n`)
  try { git(outside, ['worktree', 'add', '-q', '-b', 'wt', join(root, 'wt')]) } catch {}
  try {
    mkdirSync(join(root, 'symlinked'), { recursive: true })
    symlinkSync(join(outside, '.git'), join(root, 'symlinked', '.git'), 'junction')
  } catch {}
  shared = { root, inner, outside }
})
after(() => {
  if (savedUmask !== undefined && typeof process.umask === 'function') process.umask(savedUmask)
  if (shared === undefined) return
  rmSync(shared.root, { recursive: true, force: true, maxRetries: 5 })
  rmSync(shared.outside, { recursive: true, force: true, maxRetries: 5 })
})

function start(t, root = shared.root) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 's1', name: 'Writer', instructions: '', createdAt: 1 },
      b2: { id: 'b2', sessionId: 's2', name: 'Reader', instructions: '', createdAt: 1 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext({ services: { workspaceRegistry: { get: () => undefined, list: () => [] } } })
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    if (options.path === '/api/bot') route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  rt.resolveAgent = async id => ({ id, session: { id, header: { cwd: id === 's1' ? root : undefined } } })
  rt.sessionFolder = session => (session?.id === 's1' ? root : undefined)
  const call = async (endpoint, payload, signal) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }), ...(signal ? { signal } : {}) }))
    return response.json()
  }
  t.after(async () => { await ctx.dispose() })
  return { rt, call, root }
}

const value = async (call, endpoint, payload) => {
  const res = await call(endpoint, payload)
  assert.equal(res.ok, true, `${endpoint} failed: ${res.error?.message}`)
  return res.value
}

const tagOf = async (call) => {
  const listed = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  return { listed, tag: listed.repos.find(repo => repo.name === basename(shared.root)).tag }
}

test('repos lists the repositories of the conversation without leaking a path', { skip }, async (t) => {
  const { call, root } = start(t)
  const listed = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  assert.equal(listed.gitAvailable, true)
  assert.deepEqual(listed.repos.map(repo => repo.name).sort(), [basename(root), 'configured', 'empty', 'inner'].sort())
  const main = listed.repos.find(repo => repo.name === basename(root))
  assert.match(main.tag, /^ra-[0-9a-f]{16}$/)
  assert.match(main.head, /^[0-9a-f]{40}$/)
  assert.equal(main.branch, 'main')
  assert.equal(main.branches, 1)
  assert.equal(main.commits, 6)
  assert.equal(listed.repos.find(repo => repo.name === 'inner').commits, 1)
  const empty = listed.repos.find(repo => repo.name === 'empty')
  assert.equal(empty.head, '')
  assert.equal(empty.commits, 0)
  // No absolute path, and no author address, anywhere in the answer.
  const json = JSON.stringify(listed)
  assert.equal(json.includes(root), false)
  assert.equal(json.includes('example.test'), false)
})

test('report answers totals, the known hotspot and the contributor shares', { skip }, async (t) => {
  const { call } = start(t)
  const { tag } = await tagOf(call)
  const report = await value(call, 'repo-analysis-report', { sessionId: 's1', tag })
  assert.equal(report.vitals.commits, 6)
  assert.equal(report.vitals.branches, 1)
  assert.equal(report.vitals.tier, 'small')
  assert.equal(report.identity, 'merged')
  assert.equal(typeof report.generatedAt, 'number')
  assert.equal(report.hotspots[0].path, 'src/hot.js')
  assert.equal(report.hotspots[0].count, 5)
  assert.equal(report.hotspots[0].exists, true)
  assert.equal(report.bugMagnets[0].path, 'src/hot.js')
  const ada = report.contributors.find(person => person.name === 'Ada')
  const bob = report.contributors.find(person => person.name === 'Bob')
  assert.equal(ada.commits, 4)
  assert.equal(bob.commits, 2)
  assert.equal(Math.round(ada.share * 100), 67)
  assert.equal(Math.round(bob.share * 100), 33)
  assert.equal(report.busFactor.total, 2)
  assert.equal(report.firefighting.count, 1)
  assert.deepEqual(report.firefighting.kinds, [['revert', 1]])
  assert.equal(JSON.stringify(report).includes('example.test'), false)
})

test('the read views answer for a file, a person, a search, the map and the tech stack', { skip }, async (t) => {
  const { call } = start(t)
  const { tag } = await tagOf(call)

  const file = await value(call, 'repo-analysis-file', { sessionId: 's1', tag, path: 'src/hot.js' })
  assert.equal(file.total, 5)
  assert.equal(file.fixes, 1)
  assert.equal(file.exists, true)
  assert.equal(file.commits.length, 5)

  const person = await value(call, 'repo-analysis-person', { sessionId: 's1', tag, name: 'Ada' })
  assert.equal(person.commits, 4)
  assert.equal(person.emails, undefined)
  assert.equal(JSON.stringify(person).includes('example.test'), false)

  const found = await value(call, 'repo-analysis-search', { sessionId: 's1', tag, q: 'hot' })
  assert.deepEqual(found.files.map(entry => entry.path), ['src/hot.js'])
  assert.deepEqual(found.people, [])

  const map = await value(call, 'repo-analysis-map', { sessionId: 's1', tag })
  assert.equal(map.focus, '')
  assert.equal(map.size, 'files')
  assert.equal(map.totals.files, 6)
  const paths = map.blocks.map(block => block.path)
  assert.equal(paths.includes('src/hot.js'), true)
  assert.equal(paths.includes('package.json'), true)
  // A folder that is not in the tree has no view.
  const gone = await call('repo-analysis-map', { sessionId: 's1', tag, focus: 'src/nope' })
  assert.equal(gone.error.code, 'bot/not-found')

  const tech = await value(call, 'repo-analysis-tech', { sessionId: 's1', tag })
  assert.equal(tech.languages.some(entry => entry.name === 'JavaScript'), true)
  const categories = tech.groups.map(group => group.category)
  assert.equal(categories.includes('Frontend'), true)
  assert.equal(categories.includes('Build & deploy'), true)
  assert.equal(categories.includes('CI/CD'), true)
  assert.equal(JSON.stringify(tech).includes('example.test'), false)
})

test('no field the plugin renders carries CJK text', { skip }, async (t) => {
  const { call } = start(t)
  const { tag } = await tagOf(call)
  const views = [
    ['repo-analysis-repos', { sessionId: 's1' }],
    ['repo-analysis-report', { sessionId: 's1', tag }],
    ['repo-analysis-map', { sessionId: 's1', tag }],
    // A tight block budget folds the small entries into one "Other N items" block.
    ['repo-analysis-map', { sessionId: 's1', tag, maxBlocks: 4 }],
    ['repo-analysis-file', { sessionId: 's1', tag, path: 'src/hot.js' }],
    ['repo-analysis-person', { sessionId: 's1', tag, name: 'Ada' }],
    ['repo-analysis-search', { sessionId: 's1', tag, q: 'hot' }],
    ['repo-analysis-tech', { sessionId: 's1', tag }],
  ]
  for (const [endpoint, payload] of views) {
    const json = JSON.stringify(await value(call, endpoint, payload))
    const hit = json.match(CJK)
    assert.equal(hit === null, true, `${endpoint} returned CJK text near ${json.slice(Math.max(0, (hit?.index ?? 0) - 60), (hit?.index ?? 0) + 60)}`)
  }
  // The folded block name is one of the strings the port translates.
  const folded = await value(call, 'repo-analysis-map', { sessionId: 's1', tag, maxBlocks: 4 })
  assert.equal(folded.blocks.some(block => block.kind === 'other' && /^Other \d+ items$/.test(block.name)), true)
  // The root directory label the report groups by is the other one.
  const report = await value(call, 'repo-analysis-report', { sessionId: 's1', tag })
  const ada = report.contributors.find(person => person.name === 'Ada')
  assert.equal(ada.dirs.some(([dir]) => dir === '(root)'), true)
})

test('a path that leaves the repository is refused, and so is an unknown session', { skip }, async (t) => {
  const { call, root } = start(t)
  const { tag } = await tagOf(call)
  for (const path of ['C:/foo/bar', 'd:relative', '../outside.js', 'src/../../outside.js', join(root, 'src/hot.js'), '/etc/passwd', 'src/hot.js\0.txt']) {
    const res = await call('repo-analysis-file', { sessionId: 's1', tag, path })
    assert.equal(res.ok, false, path)
    assert.equal(res.error.code, 'bot/invalid', path)
  }
  const map = await call('repo-analysis-map', { sessionId: 's1', tag, focus: 'C:/foo' })
  assert.equal(map.error.code, 'bot/invalid')

  const unknown = await call('repo-analysis-repos', { sessionId: 'nope' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'bot/not-found')

  // A conversation with no working folder has nothing to read.
  const noFolder = await call('repo-analysis-repos', { sessionId: 's2' })
  assert.equal(noFolder.ok, false)
  assert.equal(noFolder.error.code, 'bot/invalid')

  // A tag is not a key into a repository another conversation cannot see.
  const foreign = await call('repo-analysis-report', { sessionId: 's2', tag })
  assert.equal(foreign.ok, false)
  const madeUp = await call('repo-analysis-report', { sessionId: 's1', tag: 'ra-0000000000000000' })
  assert.equal(madeUp.error.code, 'bot/not-found')
})

test('the endpoints stay readable while another host owns the team', { skip }, async (t) => {
  const { rt, call } = start(t)
  const { tag } = await tagOf(call)
  rt.readOnly = () => 'Another DeepSeek Harness is using this team'
  const report = await call('repo-analysis-report', { sessionId: 's1', tag })
  assert.equal(report.ok, true, `read-only host must still serve reads: ${report.error?.message}`)
})

test('a .git entry that leads outside the authorized roots is not a repository here', { skip }, async (t) => {
  const { call } = start(t)
  const { listed, tag } = await tagOf(call)
  const names = listed.repos.map(repo => repo.name)
  // A `gitdir:` pointer, a linked worktree and a symlinked entry all name a repository
  // outside the working root; none of them may be read.
  for (const escaped of ['linked', 'wt', 'symlinked']) assert.equal(names.includes(escaped), false, escaped)
  assert.equal(JSON.stringify(listed).includes('secret-outside'), false)
  const outside = await call('repo-analysis-file', { sessionId: 's1', tag, path: 'secret-outside.js' })
  assert.equal(outside.ok, false)
  assert.equal(outside.error.code, 'bot/not-found')
})

test('a repository config cannot colour the output or expand merge diffs', { skip }, async (t) => {
  const { call } = start(t)
  const { listed } = await tagOf(call)
  const tag = listed.repos.find(repo => repo.name === 'configured').tag
  const report = await value(call, 'repo-analysis-report', { sessionId: 's1', tag })
  assert.equal(report.vitals.commits, 4)
  // No escape sequence survived into a path, and the merge lists no file of its own.
  assert.equal(report.hotspots.every(entry => !/\u001b/.test(entry.path)), true)
  const side = await value(call, 'repo-analysis-file', { sessionId: 's1', tag, path: 'src/side.js' })
  assert.equal(side.total, 1)
  assert.equal(side.commits.some(entry => entry.subj === 'merge side'), false)
  const main = await value(call, 'repo-analysis-file', { sessionId: 's1', tag, path: 'src/a.js' })
  assert.equal(main.total, 2)
})

test('a cancelled request stops at once', { skip }, async (t) => {
  const { rt, call } = start(t)
  // No wall-clock timer: the request is cancelled the moment it has entered authorizeSession,
  // so the test never races the listing on a fast machine.
  const controller = new AbortController()
  const resolveAgent = rt.resolveAgent
  rt.resolveAgent = async (id) => {
    rt.resolveAgent = resolveAgent
    controller.abort()
    return resolveAgent(id)
  }
  const res = await call('repo-analysis-repos', { sessionId: 's1' }, controller.signal)
  assert.equal(res.ok, false)
  assert.equal(res.error.code, 'bot/aborted')

  // A cached probe answer skips the probe; a request cancelled before it starts is still refused.
  const warm = await call('repo-analysis-repos', { sessionId: 's1' })
  assert.equal(warm.ok, true, warm.error?.message)
  const before = new AbortController()
  before.abort()
  const again = await call('repo-analysis-repos', { sessionId: 's1' }, before.signal)
  assert.equal(again.ok, false)
  assert.equal(again.error.code, 'bot/aborted')
})

test('a cancelled request is refused even when no Git is on PATH', { skip }, async (t) => {
  const { rt } = start(t)
  const routes = repoAnalysisRoutes(rt, { findGit: () => undefined })
  const list = routes['repo-analysis-repos'].handler
  const body = { sessionId: 's1' }
  assert.equal((await list({ body })).gitAvailable, false)
  await assert.rejects(list({ body, signal: AbortSignal.abort() }), { code: 'bot/aborted' })
})

test('a repository inside host data or another Bot\'s private folder is not read', { skip }, async (t) => {
  const { rt, call, root } = start(t)
  const inner = join(root, 'inner')
  const seen = []
  rt.privateOwnerOf = async (real, options) => {
    seen.push(options)
    return real === inner || real.startsWith(`${inner}${sep}`) ? 'other-bot' : undefined
  }
  const listed = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  assert.equal(listed.repos.some(repo => repo.name === 'inner'), false)
  assert.equal(seen.length > 0, true)
  // The directory-traversal meaning of the privacy check, for the Bot that owns the session.
  assert.equal(seen.every(options => options?.search === true && typeof options?.self === 'string'), true)

  // A directory inside DeepSeek Harness or team data is left out the same way.
  const second = start(t)
  const configured = join(second.root, 'configured')
  second.rt.inData = async real => real === configured || real.startsWith(`${configured}${sep}`)
  const again = await value(second.call, 'repo-analysis-repos', { sessionId: 's1' })
  assert.equal(again.repos.some(repo => repo.name === 'configured'), false)
  assert.equal(again.repos.some(repo => repo.name === basename(root)), true)
})

test('views that open a cold repository share one build', { skip }, async (t) => {
  const { rt, call } = start(t)
  const { tag } = await tagOf(call)
  const internals = repoAnalysisInternalsOf(rt)
  const before = internals.builds()
  await Promise.all([
    value(call, 'repo-analysis-report', { sessionId: 's1', tag }),
    value(call, 'repo-analysis-map', { sessionId: 's1', tag }),
    value(call, 'repo-analysis-tech', { sessionId: 's1', tag }),
  ])
  assert.equal(internals.builds() - before, 1)
  assert.equal(internals.models(), 1)
  assert.equal(internals.flights(), 0)
  // A warm cache answers without building again.
  await value(call, 'repo-analysis-report', { sessionId: 's1', tag })
  assert.equal(internals.builds() - before, 1)
})

test('discovery follows in-scope directory aliases and keeps distinct case-sensitive repos', { skip }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-discovery-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const hidden = join(root, '.hidden', 'nested')
  mkdirSync(hidden, { recursive: true })
  git(hidden, ['init', '-q', '-b', 'main'])
  symlinkSync(hidden, join(root, 'alias'), 'junction')
  const upper = join(root, 'Project')
  const lower = join(root, 'project')
  mkdirSync(upper)
  git(upper, ['init', '-q', '-b', 'main'])
  let caseSensitive = true
  try {
    mkdirSync(lower)
    git(lower, ['init', '-q', '-b', 'main'])
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    caseSensitive = false
  }
  const { call } = start(t, root)
  const { repos } = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  assert.deepEqual(repos.map(repo => repo.name).sort(), caseSensitive ? ['Project', 'nested', 'project'] : ['Project', 'nested'])
  assert.equal(new Set(repos.map(repo => repo.tag)).size, repos.length)
})

test('loose object discovery respects file permissions', {
  skip: skip || (typeof process.getuid !== 'function' && 'requires POSIX file modes'),
}, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-loose-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  git(root, ['init', '-q', '-b', 'main'])
  commit(root, ADA, 'initial', { 'file.txt': 'example\n' })
  const id = git(root, ['rev-parse', 'HEAD']).toString().trim()
  const object = join(root, '.git', 'objects', id.slice(0, 2), id.slice(2))
  const { call } = start(t, root)
  const list = () => value(call, 'repo-analysis-repos', { sessionId: 's1' })
  assert.equal((await list()).repos.length, 1)
  chmodSync(object, 0o666)
  assert.deepEqual((await list()).repos, [])
  chmodSync(object, 0o444)
  assert.equal((await list()).repos.length, 1)
})

test('shallow history changes invalidate reports without moving HEAD', { skip }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-shallow-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const source = join(root, 'source')
  const clone = join(root, 'clone')
  mkdirSync(source)
  git(source, ['init', '-q', '-b', 'main'])
  for (let i = 0; i < 3; i++) commit(source, ADA, `change ${i}`, { 'file.txt': String(i) })
  git(root, ['clone', '-q', '--no-local', '--depth=1', source, clone])
  const { call } = start(t, clone)
  const { repos } = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  const [{ tag, head }] = repos
  const report = () => value(call, 'repo-analysis-report', { sessionId: 's1', tag })
  assert.equal((await report()).vitals.commits, 1)
  git(clone, ['fetch', '-q', '--deepen=1'])
  assert.equal((await report()).vitals.commits, 2)
  git(clone, ['fetch', '-q', '--unshallow'])
  const full = await report()
  assert.equal(full.head, head)
  assert.equal(full.vitals.commits, 3)
})

test('search paths round-trip into file detail with quotes, backslashes and control characters', {
  skip: skip || (process.platform === 'win32' && 'requires POSIX filenames'),
}, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-paths-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'log.showRoot', 'false'])
  git(root, ['config', 'i18n.logOutputEncoding', 'ISO-8859-1'])
  const path = 'src/odd"\\\t\npath.js'
  commit(root, { ...ADA, name: 'Amélie' }, 'Résumé', { [path]: 'export {}\n' })
  const { call } = start(t, root)
  const { repos } = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  const [{ tag }] = repos
  const found = await value(call, 'repo-analysis-search', { sessionId: 's1', tag, q: 'odd' })
  assert.deepEqual(found.files.map(file => file.path), [path])
  const file = await value(call, 'repo-analysis-file', { sessionId: 's1', tag, path: found.files[0].path })
  assert.equal(file.exists, true)
  assert.equal(file.total, 1)
  const person = await value(call, 'repo-analysis-person', { sessionId: 's1', tag, name: 'Amélie' })
  assert.equal(person.commits, 1)
})

test('internal .git symlinks pointing outside the authorized root are rejected', { skip }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-symwork-')))
  const external = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-symext-')))
  t.after(() => {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 })
    rmSync(external, { recursive: true, force: true, maxRetries: 5 })
  })

  // External secret repository outside the session's root (packed so objects/pack has real files too),
  // plus a second unpacked external repo so objects/<hex2>/<hex38> has real loose object files.
  git(external, ['init', '-q', '-b', 'main'])
  commit(external, ADA, 'secret work', { 'secret.js': 'export const secret = 1\n' })
  git(external, ['repack', '-ad', '-q'])
  const extGraft = join(external, 'ext-grafts')
  writeFileSync(extGraft, '')

  const externalLoose = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-symloose-')))
  t.after(() => rmSync(externalLoose, { recursive: true, force: true, maxRetries: 5 }))
  git(externalLoose, ['init', '-q', '-b', 'main'])
  commit(externalLoose, ADA, 'loose secret', { 'loose-secret.js': 'export const s = 1\n' })
  const looseHead = git(externalLoose, ['rev-parse', 'HEAD']).toString().trim()
  const looseFanout = looseHead.slice(0, 2)
  const looseRest = looseHead.slice(2)
  const extLooseObj = join(externalLoose, '.git', 'objects', looseFanout, looseRest)

  // Control: one clean repo inside the workspace that MUST still be listed.
  const ok = join(work, 'ok')
  mkdirSync(ok, { recursive: true })
  git(ok, ['init', '-q', '-b', 'main'])
  commit(ok, ADA, 'ok work', { 'ok.js': 'export const ok = 1\n' })

  const trySymlink = (target, linkPath, type) => {
    try {
      symlinkSync(target, linkPath, type)
      return true
    } catch {
      return false
    }
  }

  // 1. Regular `.git/` directory whose `objects` is a symlink to external `.git/objects`.
  const symObjects = join(work, 'sym-objects')
  mkdirSync(symObjects, { recursive: true })
  git(symObjects, ['init', '-q', '-b', 'main'])
  rmSync(join(symObjects, '.git', 'objects'), { recursive: true, force: true })
  const canDirLink = trySymlink(join(external, '.git', 'objects'), join(symObjects, '.git', 'objects'), 'junction')
  copyFileSync(join(external, '.git', 'refs', 'heads', 'main'), join(symObjects, '.git', 'refs', 'heads', 'main'))

  // 2. Regular `.git/` directory whose `refs` is a symlink to external `.git/refs`.
  const symRefs = join(work, 'sym-refs')
  mkdirSync(symRefs, { recursive: true })
  git(symRefs, ['init', '-q', '-b', 'main'])
  rmSync(join(symRefs, '.git', 'refs'), { recursive: true, force: true })
  if (canDirLink) trySymlink(join(external, '.git', 'refs'), join(symRefs, '.git', 'refs'), 'junction')

  // 3. Regular `.git/` directory whose nested `refs/heads` is a symlink to external `.git/refs/heads`.
  const symRefsHeads = join(work, 'sym-refs-heads')
  mkdirSync(symRefsHeads, { recursive: true })
  git(symRefsHeads, ['init', '-q', '-b', 'main'])
  rmSync(join(symRefsHeads, '.git', 'refs', 'heads'), { recursive: true, force: true })
  if (canDirLink) trySymlink(join(external, '.git', 'refs', 'heads'), join(symRefsHeads, '.git', 'refs', 'heads'), 'junction')

  // 4. Regular `.git/` directory whose `objects/pack` is a symlink to external `.git/objects/pack`.
  const symPack = join(work, 'sym-pack')
  mkdirSync(symPack, { recursive: true })
  git(symPack, ['init', '-q', '-b', 'main'])
  rmSync(join(symPack, '.git', 'objects', 'pack'), { recursive: true, force: true })
  if (canDirLink) trySymlink(join(external, '.git', 'objects', 'pack'), join(symPack, '.git', 'objects', 'pack'), 'junction')
  copyFileSync(join(external, '.git', 'refs', 'heads', 'main'), join(symPack, '.git', 'refs', 'heads', 'main'))

  // 5. Regular `.git/` directory whose `HEAD` is a file symlink to external `.git/HEAD`.
  const symHead = join(work, 'sym-head')
  mkdirSync(symHead, { recursive: true })
  git(symHead, ['init', '-q', '-b', 'main'])
  commit(symHead, ADA, 'local head', { 'h.js': 'export const h = 1\n' })
  rmSync(join(symHead, '.git', 'HEAD'), { force: true })
  const canFileLink = trySymlink(join(external, '.git', 'HEAD'), join(symHead, '.git', 'HEAD'), 'file')

  // 6. Regular `.git/` directory whose `info/grafts` is a file symlink to an external file.
  const symGrafts = join(work, 'sym-grafts')
  mkdirSync(symGrafts, { recursive: true })
  git(symGrafts, ['init', '-q', '-b', 'main'])
  commit(symGrafts, ADA, 'local grafts', { 'g.js': 'export const g = 1\n' })
  if (canFileLink) trySymlink(extGraft, join(symGrafts, '.git', 'info', 'grafts'), 'file')

  // 7. Regular `.git/objects/<hex2>/` directory containing a loose-object file symlink to an external object.
  const symLooseObj = join(work, 'sym-loose-obj')
  mkdirSync(symLooseObj, { recursive: true })
  git(symLooseObj, ['init', '-q', '-b', 'main'])
  mkdirSync(join(symLooseObj, '.git', 'objects', looseFanout), { recursive: true })
  if (canFileLink) trySymlink(extLooseObj, join(symLooseObj, '.git', 'objects', looseFanout, looseRest), 'file')
  copyFileSync(join(externalLoose, '.git', 'refs', 'heads', 'main'), join(symLooseObj, '.git', 'refs', 'heads', 'main'))

  // 8. `.git/objects/<hex2>` symlinked to an in-scope directory containing an escaping loose-object symlink.
  const symFanoutIndir = join(work, 'sym-fanout-indir')
  const inScopeFanout = join(work, '.proxy-fanout')
  mkdirSync(symFanoutIndir, { recursive: true })
  mkdirSync(inScopeFanout, { recursive: true })
  git(symFanoutIndir, ['init', '-q', '-b', 'main'])
  if (canFileLink) trySymlink(extLooseObj, join(inScopeFanout, looseRest), 'file')
  if (canDirLink) trySymlink(inScopeFanout, join(symFanoutIndir, '.git', 'objects', looseFanout), 'junction')
  copyFileSync(join(externalLoose, '.git', 'refs', 'heads', 'main'), join(symFanoutIndir, '.git', 'refs', 'heads', 'main'))

  const { call } = start(t, work)
  const listed = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  const names = listed.repos.map(repo => repo.name)
  assert.equal(names.includes('ok'), true)
  if (canDirLink) {
    for (const escaped of ['sym-objects', 'sym-refs', 'sym-refs-heads', 'sym-pack']) {
      assert.equal(names.includes(escaped), false, `${escaped} must be rejected`)
    }
  }
  if (canFileLink) {
    for (const escaped of ['sym-head', 'sym-grafts', 'sym-loose-obj']) {
      assert.equal(names.includes(escaped), false, `${escaped} must be rejected`)
    }
  }
  if (canDirLink && canFileLink) {
    assert.equal(names.includes('sym-fanout-indir'), false, 'sym-fanout-indir must be rejected')
  }
})

test('objects/info/alternates pointing outside scope or to a private bot is rejected while in-scope alternates work', { skip }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-altwork-')))
  const external = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-altext-')))
  t.after(() => {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 })
    rmSync(external, { recursive: true, force: true, maxRetries: 5 })
  })

  // External repo outside authorized root.
  git(external, ['init', '-q', '-b', 'main'])
  commit(external, ADA, 'external secret', { 'secret.js': 'export const secret = 1\n' })
  const extObjects = join(external, '.git', 'objects')

  // Legitimate in-scope base repo.
  const base = join(work, 'base')
  mkdirSync(base, { recursive: true })
  git(base, ['init', '-q', '-b', 'main'])
  commit(base, ADA, 'base commit', { 'base.js': 'export const base = 1\n' })
  const baseObjects = join(base, '.git', 'objects')

  // Private repo inside the same root (belongs to another Bot).
  const priv = join(work, 'priv')
  mkdirSync(priv, { recursive: true })
  git(priv, ['init', '-q', '-b', 'main'])
  commit(priv, ADA, 'private commit', { 'priv.js': 'export const priv = 1\n' })
  const privObjects = join(priv, '.git', 'objects')

  const makeAltRepo = (name, altContent, sourceRepo) => {
    const dir = join(work, name)
    mkdirSync(dir, { recursive: true })
    git(dir, ['init', '-q', '-b', 'main'])
    const infoDir = join(dir, '.git', 'objects', 'info')
    mkdirSync(infoDir, { recursive: true })
    writeFileSync(join(infoDir, 'alternates'), altContent)
    if (sourceRepo) copyFileSync(join(sourceRepo, '.git', 'refs', 'heads', 'main'), join(dir, '.git', 'refs', 'heads', 'main'))
    return dir
  }

  // 1. Absolute external alternate -> rejected.
  makeAltRepo('alt-abs', `${extObjects}\n`, external)

  // 2. Relative external alternate (resolved against `<gitdir>/objects`) -> rejected.
  const relDir = join(work, 'alt-rel')
  mkdirSync(relDir, { recursive: true })
  git(relDir, ['init', '-q', '-b', 'main'])
  const relAlt = relative(join(relDir, '.git', 'objects'), extObjects).split(sep).join('/')
  mkdirSync(join(relDir, '.git', 'objects', 'info'), { recursive: true })
  writeFileSync(join(relDir, '.git', 'objects', 'info', 'alternates'), `# comment line\n\n${relAlt}\n`)
  copyFileSync(join(external, '.git', 'refs', 'heads', 'main'), join(relDir, '.git', 'refs', 'heads', 'main'))

  // 3. C-quoted external alternate (including octal escape) -> rejected.
  const octFirst = `\\${extObjects.charCodeAt(0).toString(8).padStart(3, '0')}`
  const quotedExt = `"${octFirst}${extObjects.slice(1).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\n`
  makeAltRepo('alt-quoted', quotedExt, external)

  // 3b. Malformed C-quoted alternate -> fails closed and is rejected.
  makeAltRepo('alt-malformed', `"${baseObjects}\n`, base)

  // 4. Chained alternate: alt-chain -> alt-mid (inside root) -> external -> rejected!
  const mid = makeAltRepo('alt-mid', `${extObjects}\n`, external)
  makeAltRepo('alt-chain', `${join(mid, '.git', 'objects')}\n`, external)

  // 5. Nonexistent alternate path -> rejected.
  makeAltRepo('alt-missing', `${join(work, 'does-not-exist', 'objects')}\n`, base)

  // 6. Alternate pointing to another Bot's private folder inside the same workspace -> rejected.
  makeAltRepo('alt-private', `${privObjects}\n`, priv)

  // 7. Cyclic in-scope alternates: terminates cleanly without infinite recursion.
  const cycA = join(work, 'alt-cycle-a')
  const cycB = join(work, 'alt-cycle-b')
  mkdirSync(join(cycA, '.git', 'objects', 'info'), { recursive: true })
  mkdirSync(join(cycB, '.git', 'objects', 'info'), { recursive: true })
  git(cycA, ['init', '-q', '-b', 'main'])
  git(cycB, ['init', '-q', '-b', 'main'])
  writeFileSync(join(cycA, '.git', 'objects', 'info', 'alternates'), `${join(cycB, '.git', 'objects')}\n`)
  writeFileSync(join(cycB, '.git', 'objects', 'info', 'alternates'), `${join(cycA, '.git', 'objects')}\n`)

  // 8. Positive control: valid in-scope alternate (with comments & blank lines) -> allowed!
  makeAltRepo('alt-in-scope', `# shared sibling objects\n\n${baseObjects}\n`, base)

  const { rt, call } = start(t, work)
  rt.privateOwnerOf = async (real) => (real === priv || real.startsWith(`${priv}${sep}`) ? 'other-bot' : undefined)

  const listed = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  const names = listed.repos.map(repo => repo.name).sort()
  for (const rejected of ['alt-abs', 'alt-rel', 'alt-quoted', 'alt-malformed', 'alt-mid', 'alt-chain', 'alt-missing', 'alt-private', 'priv']) {
    assert.equal(names.includes(rejected), false, `${rejected} must be rejected`)
  }
  assert.equal(names.includes('base'), true)
  assert.equal(names.includes('alt-in-scope'), true)

  // Verify the in-scope shared repo can actually be analyzed end-to-end.
  const sharedTag = listed.repos.find(repo => repo.name === 'alt-in-scope').tag
  const report = await value(call, 'repo-analysis-report', { sessionId: 's1', tag: sharedTag })
  assert.equal(report.vitals.commits, 1)
  assert.equal(report.hotspots[0].path, 'base.js')
})

test('git config [include] and [includeIf] pointing outside scope are rejected before spawning git', { skip }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-incwork-')))
  const external = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-incext-')))
  t.after(() => {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 })
    rmSync(external, { recursive: true, force: true, maxRetries: 5 })
  })

  const extConfig = join(external, 'ext.gitconfig')
  writeFileSync(extConfig, '[user]\n\tname = External\n')

  const makeRepo = (name) => {
    const dir = join(work, name)
    mkdirSync(dir, { recursive: true })
    git(dir, ['init', '-q', '-b', 'main'])
    commit(dir, ADA, `${name} commit`, { 'index.js': 'export const ok = 1\n' })
    return dir
  }

  // Control clean repo + valid in-scope include + valid in-scope linked worktree.
  const ok = makeRepo('ok')
  const incInScope = makeRepo('inc-in-scope')
  writeFileSync(join(incInScope, '.git', 'local-ok.inc'), '[user]\n\tname = Local\n')
  appendFileSync(join(incInScope, '.git', 'config'), '\n[include]\n\tpath = ./local-ok.inc\n')
  git(ok, ['worktree', 'add', '-q', '-b', 'wt-in-scope', join(work, 'wt-in-scope')])

  // 1. Absolute external [include] -> rejected.
  const incAbs = makeRepo('inc-abs')
  appendFileSync(join(incAbs, '.git', 'config'), `\n[include]\n\tpath = ${extConfig.split(sep).join('/')}\n`)

  // 2. Relative external [include] -> rejected.
  const incRel = makeRepo('inc-rel')
  const relExt = relative(join(incRel, '.git'), extConfig).split(sep).join('/')
  appendFileSync(join(incRel, '.git', 'config'), `\n[include]\n\tpath = ${relExt}\n`)

  // 3. Conditional [includeIf] pointing outside -> rejected.
  const incIf = makeRepo('inc-if')
  appendFileSync(join(incIf, '.git', 'config'), `\n[includeIf "gitdir:/"]\n\tpath = ${extConfig.split(sep).join('/')}\n`)

  // 4. Transitive chained include: config -> ./local-bad.inc -> external -> rejected.
  const incChain = makeRepo('inc-chain')
  writeFileSync(join(incChain, '.git', 'local-bad.inc'), `[include]\n\tpath = ${extConfig.split(sep).join('/')}\n`)
  appendFileSync(join(incChain, '.git', 'config'), '\n[include]\n\tpath = ./local-bad.inc\n')

  // 5. config.worktree with external [include] -> rejected.
  const incWt = makeRepo('inc-worktree')
  writeFileSync(join(incWt, '.git', 'config.worktree'), `[include]\n\tpath = ${extConfig.split(sep).join('/')}\n`)

  // 6. Malformed [include] quoting -> rejected fail-closed.
  const incMalformed = makeRepo('inc-malformed')
  appendFileSync(join(incMalformed, '.git', 'config'), '\n[include]\n\tpath = "unclosed\n')

  const { call } = start(t, work)
  const listed = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  const names = listed.repos.map(repo => repo.name).sort()
  assert.deepEqual(names, ['inc-in-scope', 'ok', 'wt-in-scope'])

  // Also prove zero git binaries are ever spawned for a repository rejected by config include pre-fencing.
  const spawnedArgs = []
  const fakeRt = {
    load: async () => {},
    chatOwners: new Map([['s1', 'b1']]),
    resolveAgent: async id => ({ id, session: { id, header: { cwd: incAbs } } }),
    sessionFolder: () => incAbs,
  }
  const routes = repoAnalysisRoutes(fakeRt, {
    spawn: (cmd, args, opts) => {
      spawnedArgs.push(args)
      return nodeSpawn(cmd, args, opts)
    },
  })
  const res = await routes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
  assert.deepEqual(res.repos, [])
  assert.equal(spawnedArgs.length, 0, `expected 0 git spawns for rejected include repo, got ${spawnedArgs.length}`)
})

test('world-writable is always refused; group-writable is permitted only for verified UPG and refused for shared groups', {
  skip: skip || (typeof process.getuid !== 'function' ? 'POSIX uid/mode check only' : false),
}, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-ww-')))
  t.after(() => {
    // Restore permissions before recursive removal.
    for (const rel of [
      'ww-root', 'ww-dotgit/.git', 'ww-objects/.git/objects',
      'gw-dotgit', 'gw-dotgit/.git', 'gw-dotgit/.git/config', 'gw-dotgit/.git/refs/heads/main',
      'gw-config/.git/config', 'gw-alternates/.git/objects/info/alternates', 'gw-refs/.git/refs/heads/main',
    ]) {
      try { chmodSync(join(work, rel), 0o755) } catch {}
    }
    rmSync(work, { recursive: true, force: true, maxRetries: 5 })
  })

  const makeRepo = (name) => {
    const dir = join(work, name)
    mkdirSync(dir, { recursive: true })
    git(dir, ['init', '-q', '-b', 'main'])
    commit(dir, ADA, `${name} commit`, { 'a.js': 'export const a = 1\n' })
    return dir
  }

  makeRepo('ok')
  const wwRoot = makeRepo('ww-root')
  const wwDotGit = makeRepo('ww-dotgit')
  const wwObjects = makeRepo('ww-objects')
  const gwDotGit = makeRepo('gw-dotgit')
  const gwConfig = makeRepo('gw-config')
  const gwAlt = makeRepo('gw-alternates')
  const gwRefs = makeRepo('gw-refs')
  mkdirSync(join(gwAlt, '.git', 'objects', 'info'), { recursive: true })
  writeFileSync(join(gwAlt, '.git', 'objects', 'info', 'alternates'), '')

  chmodSync(wwRoot, 0o777)
  chmodSync(join(wwDotGit, '.git'), 0o777)
  chmodSync(join(wwObjects, '.git', 'objects'), 0o777)
  chmodSync(gwDotGit, 0o775)
  chmodSync(join(gwDotGit, '.git'), 0o775)
  chmodSync(join(gwDotGit, '.git', 'config'), 0o664)
  chmodSync(join(gwDotGit, '.git', 'refs', 'heads', 'main'), 0o664)
  chmodSync(join(gwConfig, '.git', 'config'), 0o664)
  chmodSync(join(gwAlt, '.git', 'objects', 'info', 'alternates'), 0o664)
  chmodSync(join(gwRefs, '.git', 'refs', 'heads', 'main'), 0o664)

  // 1. World-writable entries are always refused regardless of UPG status.
  const { call } = start(t, work)
  const listedDefault = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  for (const ww of ['ww-root', 'ww-dotgit', 'ww-objects']) {
    assert.equal(listedDefault.repos.some(repo => repo.name === ww), false, `${ww} must always be rejected`)
  }
  assert.equal(listedDefault.repos.some(repo => repo.name === 'ok'), true)

  // 2. When primary group is shared (`isPrivateUserGroup: false`), all group-writable repos
  //    are refused fail-closed with 0 git spawns.
  const sharedRt = {
    load: async () => {},
    chatOwners: new Map([['s1', 'b1']]),
    resolveAgent: async id => ({ id, session: { id, header: { cwd: work } } }),
    sessionFolder: () => work,
  }
  const sharedRoutes = repoAnalysisRoutes(sharedRt, { isPrivateUserGroup: () => false })
  const sharedListed = await sharedRoutes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
  assert.deepEqual(sharedListed.repos.map(repo => repo.name), ['ok'])

  for (const targetDir of [wwRoot, wwDotGit, gwDotGit, gwConfig, gwAlt, gwRefs]) {
    const spawnedArgs = []
    const fakeRt = {
      load: async () => {},
      chatOwners: new Map([['s1', 'b1']]),
      resolveAgent: async id => ({ id, session: { id, header: { cwd: targetDir } } }),
      sessionFolder: () => targetDir,
    }
    const routes = repoAnalysisRoutes(fakeRt, {
      isPrivateUserGroup: () => false,
      spawn: (cmd, args, opts) => {
        spawnedArgs.push(args)
        return nodeSpawn(cmd, args, opts)
      },
    })
    const res = await routes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
    assert.deepEqual(res.repos, [])
    assert.equal(spawnedArgs.length, 0, `expected 0 git spawns for ${basename(targetDir)}, got ${spawnedArgs.length}`)
  }

  // 3. When primary group is a verified single-member UPG (`isPrivateUserGroup: true`,
  //    modeling default Ubuntu/Fedora `umask 0002`), user-owned 0775/0664 repos are allowed
  //    and analyzable while world-writable 0777 repos remain rejected with 0 git spawns.
  const upgRt = {
    load: async () => {},
    chatOwners: new Map([['s1', 'b1']]),
    resolveAgent: async id => ({ id, session: { id, header: { cwd: work } } }),
    sessionFolder: () => work,
  }
  const upgRoutes = repoAnalysisRoutes(upgRt, { isPrivateUserGroup: () => true })
  const upgListed = await upgRoutes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
  const upgNames = upgListed.repos.map(repo => repo.name).sort()
  assert.deepEqual(upgNames, ['gw-alternates', 'gw-config', 'gw-dotgit', 'gw-refs', 'ok'])
  const gwTag = upgListed.repos.find(repo => repo.name === 'gw-dotgit').tag
  const gwReport = await upgRoutes['repo-analysis-report'].handler({ body: { sessionId: 's1', tag: gwTag } })
  assert.equal(gwReport.vitals.commits, 1)
})

test('swapping .git during git execution is detected via (dev, ino) verification and refused without caching', { skip }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-toctou-work-')))
  const external = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-toctou-ext-')))
  t.after(() => {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 })
    rmSync(external, { recursive: true, force: true, maxRetries: 5 })
  })

  git(external, ['init', '-q', '-b', 'main'])
  commit(external, ADA, 'external secret', { 'secret.js': 'export const secret = 1\n' })

  const victim = join(work, 'victim')
  mkdirSync(victim, { recursive: true })
  git(victim, ['init', '-q', '-b', 'main'])
  commit(victim, ADA, 'victim local', { 'local.js': 'export const local = 1\n' })

  let armSwap = false
  let swapped = false
  const fakeRt = {
    load: async () => {},
    chatOwners: new Map([['s1', 'b1']]),
    resolveAgent: async id => ({ id, session: { id, header: { cwd: work } } }),
    sessionFolder: () => work,
  }
  const routes = repoAnalysisRoutes(fakeRt, {
    spawn: (cmd, args, opts) => {
      // Simulate an atomic `.git` swap right as `buildModel`'s `git log` runs, after pre-fencing passed.
      if (armSwap && !swapped && args.includes('log') && args.includes('--name-status')) {
        swapped = true
        const dotGit = join(victim, '.git')
        const backup = join(victim, '.git.orig')
        renameSync(dotGit, backup)
        try {
          symlinkSync(join(external, '.git'), dotGit, 'junction')
        } catch {
          // If symlinks are unavailable (unprivileged Windows), create a fresh directory with a new inode.
          mkdirSync(dotGit, { recursive: true })
        }
      }
      return nodeSpawn(cmd, args, opts)
    },
  })

  const listed = await routes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
  const tag = listed.repos.find(repo => repo.name === 'victim')?.tag
  assert.ok(tag, 'victim repo should be discovered before swap')

  armSwap = true
  await assert.rejects(
    () => routes['repo-analysis-report'].handler({ body: { sessionId: 's1', tag } }),
    error => error?.code === 'bot/refused',
  )
  assert.equal(swapped, true)
  assert.equal(repoAnalysisInternalsOf(fakeRt).models(), 0, 'swapped repo model must never be cached')
})

test('symlinked .git/config and symlinked nested config includes cannot escape via relative include.path', { skip }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-symcfg-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

  // Authorized root sits three levels deeper than `base`, matching the PoC layout `/ws/a/b/c`.
  const work = join(base, 'a', 'b', 'c')
  mkdirSync(work, { recursive: true })
  writeFileSync(join(base, 'outside.cfg'), '[user]\n\tname = Outside\n')

  const makeRepo = (name) => {
    const dir = join(work, name)
    mkdirSync(dir, { recursive: true })
    git(dir, ['init', '-q', '-b', 'main'])
    commit(dir, ADA, `${name} commit`, { 'index.js': 'export const ok = 1\n' })
    return dir
  }

  const trySymlink = (target, linkPath, type) => {
    try {
      symlinkSync(target, linkPath, type)
      return true
    } catch {
      return false
    }
  }

  makeRepo('ok')

  // 1. Exact PoC: `.git/config` is a symlink pointing deeper (`../d1/d2/d3/d4/real.cfg`),
  //    whose relative `include.path = ../../../../../outside.cfg` stays inside `work` relative
  //    to `realpath`, but escapes `work` to `base/outside.cfg` relative to logical `.git/`.
  const symCfg = makeRepo('sym-config')
  const deep1 = join(symCfg, 'd1', 'd2', 'd3', 'd4')
  mkdirSync(deep1, { recursive: true })
  writeFileSync(join(deep1, 'real.cfg'), '[core]\n\trepositoryformatversion = 0\n[include]\n\tpath = ../../../../../outside.cfg\n')
  rmSync(join(symCfg, '.git', 'config'), { force: true })
  const canFileLink = trySymlink('../d1/d2/d3/d4/real.cfg', join(symCfg, '.git', 'config'), 'file')

  // 2. Regular `.git/config` includes `./link.cfg`, where `link.cfg` is a symlink pointing deeper.
  const symNested = makeRepo('sym-nested-inc')
  const deep2 = join(symNested, 'd1', 'd2', 'd3', 'd4')
  mkdirSync(deep2, { recursive: true })
  writeFileSync(join(deep2, 'real.cfg'), '[include]\n\tpath = ../../../../../outside.cfg\n')
  if (canFileLink) trySymlink('../d1/d2/d3/d4/real.cfg', join(symNested, '.git', 'link.cfg'), 'file')
  appendFileSync(join(symNested, '.git', 'config'), '\n[include]\n\tpath = ./link.cfg\n')

  // 3. Regular `.git/config` includes `./sub/real.cfg`, where `sub` is a directory symlink
  //    pointing deeper and `real.cfg` itself is a regular file with an escaping relative include.
  const symDirInc = makeRepo('sym-dir-inc')
  const deep3 = join(symDirInc, 'd1', 'd2', 'd3', 'd4')
  mkdirSync(deep3, { recursive: true })
  writeFileSync(join(deep3, 'real.cfg'), '[include]\n\tpath = ../../../../../../outside.cfg\n')
  const canDirLink = trySymlink(deep3, join(symDirInc, '.git', 'sub'), 'junction')
  appendFileSync(join(symDirInc, '.git', 'config'), '\n[include]\n\tpath = ./sub/real.cfg\n')

  const { call } = start(t, work)
  const listed = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  const names = listed.repos.map(repo => repo.name)
  assert.equal(names.includes('ok'), true)
  if (canFileLink) {
    assert.equal(names.includes('sym-config'), false, 'symlinked .git/config must be rejected')
    assert.equal(names.includes('sym-nested-inc'), false, 'symlinked nested include must be rejected')
  }
  if (canDirLink) {
    assert.equal(names.includes('sym-dir-inc'), false, 'include through symlinked intermediate dir must be rejected')
  }

  // Prove zero git processes are ever spawned on any of the rejected symlink-config repos.
  for (const [enabled, targetDir] of [[canFileLink, symCfg], [canFileLink, symNested], [canDirLink, symDirInc]]) {
    if (!enabled) continue
    const spawnedArgs = []
    const fakeRt = {
      load: async () => {},
      chatOwners: new Map([['s1', 'b1']]),
      resolveAgent: async id => ({ id, session: { id, header: { cwd: targetDir } } }),
      sessionFolder: () => targetDir,
    }
    const routes = repoAnalysisRoutes(fakeRt, {
      spawn: (cmd, args, opts) => {
        spawnedArgs.push(args)
        return nodeSpawn(cmd, args, opts)
      },
    })
    const res = await routes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
    assert.deepEqual(res.repos, [])
    assert.equal(spawnedArgs.length, 0, `expected 0 git spawns for ${basename(targetDir)}, got ${spawnedArgs.length}`)
  }
})

test('depth-2 transitive config includes (config -> a.cfg -> b.cfg) are verified in (dev, ino) TOCTOU snapshot', { skip }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-inc2-')))
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }))

  const repo = join(work, 'nested-inc')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', 'main'])
  commit(repo, ADA, 'nested include commit', { 'a.js': 'export const a = 1\n' })

  const aCfg = join(repo, '.git', 'a.cfg')
  const bCfg = join(repo, '.git', 'b.cfg')
  writeFileSync(bCfg, '[user]\n\tname = Depth2\n')
  writeFileSync(aCfg, '[include]\n\tpath = ./b.cfg\n')
  appendFileSync(join(repo, '.git', 'config'), '\n[include]\n\tpath = ./a.cfg\n')

  let armSwap = false
  let swapped = false
  const fakeRt = {
    load: async () => {},
    chatOwners: new Map([['s1', 'b1']]),
    resolveAgent: async id => ({ id, session: { id, header: { cwd: work } } }),
    sessionFolder: () => work,
  }
  const routes = repoAnalysisRoutes(fakeRt, {
    spawn: (cmd, args, opts) => {
      if (armSwap && !swapped && args.includes('log') && args.includes('--name-status')) {
        swapped = true
        // Atomically replace depth-2 include `b.cfg` with a fresh inode mid-run.
        const replacement = join(repo, '.git', 'b.cfg.next')
        writeFileSync(replacement, '[user]\n\tname = Swapped\n')
        renameSync(replacement, bCfg)
      }
      return nodeSpawn(cmd, args, opts)
    },
  })

  const listed = await routes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
  const tag = listed.repos.find(entry => entry.name === 'nested-inc')?.tag
  assert.ok(tag, 'valid depth-2 in-scope include repo should be listed')

  armSwap = true
  await assert.rejects(
    () => routes['repo-analysis-report'].handler({ body: { sessionId: 's1', tag } }),
    error => error?.code === 'bot/refused',
  )
  assert.equal(swapped, true)
  assert.equal(repoAnalysisInternalsOf(fakeRt).models(), 0, 'model built across depth-2 include swap must not be cached')
})

test('bare CR in [include]/[includeIf] headers and %(prefix)/ interpolation are rejected with 0 git spawns', { skip }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-crprefix-work-')))
  const external = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-crprefix-ext-')))
  t.after(() => {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 })
    rmSync(external, { recursive: true, force: true, maxRetries: 5 })
  })

  const extConfig = join(external, 'outside.cfg')
  writeFileSync(extConfig, '[user]\n\tname = Outside\n')

  const makeRepo = (name) => {
    const dir = join(work, name)
    mkdirSync(dir, { recursive: true })
    git(dir, ['init', '-q', '-b', 'main'])
    commit(dir, ADA, `${name} commit`, { 'index.js': 'export const ok = 1\n' })
    return dir
  }

  makeRepo('ok')

  // 1. Bare CR before subsection quote in [includeIf\r"gitdir:/"]
  const crIncludeIf = makeRepo('cr-includeif')
  appendFileSync(join(crIncludeIf, '.git', 'config'), `\n[includeIf\r"gitdir:/"]\n\tpath = ${extConfig.split(sep).join('/')}\n`)

  // 2. Bare CR before closing bracket in [include\r]
  const crInclude = makeRepo('cr-include')
  appendFileSync(join(crInclude, '.git', 'config'), `\n[include\r]\n\tpath = ${extConfig.split(sep).join('/')}\n`)

  // 3. Git %(prefix)/ path interpolation in include.path
  const prefixInterp = makeRepo('prefix-interp')
  appendFileSync(join(prefixInterp, '.git', 'config'), '\n[include]\n\tpath = %(prefix)/../../outside.cfg\n')

  // 4. ~user/ home-directory expansion in include.path
  const tildeUser = makeRepo('tilde-user')
  appendFileSync(join(tildeUser, '.git', 'config'), '\n[include]\n\tpath = ~otheruser/secret.cfg\n')

  const { call } = start(t, work)
  const listed = await value(call, 'repo-analysis-repos', { sessionId: 's1' })
  assert.deepEqual(listed.repos.map(repo => repo.name), ['ok'])

  // Prove zero git processes are ever spawned on any of the four crafted repos.
  for (const targetDir of [crIncludeIf, crInclude, prefixInterp, tildeUser]) {
    const spawnedArgs = []
    const fakeRt = {
      load: async () => {},
      chatOwners: new Map([['s1', 'b1']]),
      resolveAgent: async id => ({ id, session: { id, header: { cwd: targetDir } } }),
      sessionFolder: () => targetDir,
    }
    const routes = repoAnalysisRoutes(fakeRt, {
      spawn: (cmd, args, opts) => {
        spawnedArgs.push(args)
        return nodeSpawn(cmd, args, opts)
      },
    })
    const res = await routes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
    assert.deepEqual(res.repos, [])
    assert.equal(spawnedArgs.length, 0, `expected 0 git spawns for ${basename(targetDir)}, got ${spawnedArgs.length}`)
  }
})

test('in-place rewrite of objects/info/alternates (same inode) during git execution is detected via SHA-256 hash', { skip }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-inplace-work-')))
  const external = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-inplace-ext-')))
  t.after(() => {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 })
    rmSync(external, { recursive: true, force: true, maxRetries: 5 })
  })

  git(external, ['init', '-q', '-b', 'main'])
  commit(external, ADA, 'external secret', { 'secret.js': 'export const s = 1\n' })

  const repo = join(work, 'inplace-alt')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', 'main'])
  commit(repo, ADA, 'local commit', { 'a.js': 'export const a = 1\n' })
  const altFile = join(repo, '.git', 'objects', 'info', 'alternates')
  mkdirSync(dirname(altFile), { recursive: true })
  writeFileSync(altFile, '')
  const origIno = lstatSync(altFile, { bigint: true }).ino

  let armRewrite = false
  let rewrote = false
  const fakeRt = {
    load: async () => {},
    chatOwners: new Map([['s1', 'b1']]),
    resolveAgent: async id => ({ id, session: { id, header: { cwd: work } } }),
    sessionFolder: () => work,
  }
  const routes = repoAnalysisRoutes(fakeRt, {
    spawn: (cmd, args, opts) => {
      if (armRewrite && !rewrote && args.includes('log') && args.includes('--name-status')) {
        rewrote = true
        // Rewrite alternates in place (preserving the exact same inode!).
        writeFileSync(altFile, `${join(external, '.git', 'objects')}\n`)
      }
      return nodeSpawn(cmd, args, opts)
    },
  })

  const listed = await routes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
  const tag = listed.repos.find(entry => entry.name === 'inplace-alt')?.tag
  assert.ok(tag, 'repo with empty alternates should be discovered initially')

  armRewrite = true
  await assert.rejects(
    () => routes['repo-analysis-report'].handler({ body: { sessionId: 's1', tag } }),
    error => error?.code === 'bot/refused',
  )
  assert.equal(rewrote, true)
  assert.equal(lstatSync(altFile, { bigint: true }).ino, origIno, 'rewrite must preserve inode to prove SHA-256 hash caught it')
  assert.equal(repoAnalysisInternalsOf(fakeRt).models(), 0, 'in-place rewritten repo model must never be cached')
})

test('repoOfTag short-circuits discovery and does not spawn git for unrelated workspace repositories', { skip }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-shortcircuit-')))
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }))

  const repoA = join(work, 'repo-a')
  const repoB = join(work, 'repo-b')
  for (const [dir, file] of [[repoA, 'alpha.js'], [repoB, 'beta.js']]) {
    mkdirSync(dir, { recursive: true })
    git(dir, ['init', '-q', '-b', 'main'])
    commit(dir, ADA, `add ${file}`, { [file]: 'export const x = 1\n' })
  }

  const spawnedArgs = []
  const fakeRt = {
    load: async () => {},
    chatOwners: new Map([['s1', 'b1']]),
    resolveAgent: async id => ({ id, session: { id, header: { cwd: work } } }),
    sessionFolder: () => work,
  }
  const routes = repoAnalysisRoutes(fakeRt, {
    // DT_UNKNOWN still needs to discover both repositories through lstat.
    listRoot: async () => ['repo-a', 'repo-b'].map(name => ({
      name, isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false,
    })),
    spawn: (cmd, args, opts) => {
      spawnedArgs.push(args)
      return nodeSpawn(cmd, args, opts)
    },
  })

  const listed = await routes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
  const tagA = listed.repos.find(entry => entry.name === 'repo-a')?.tag
  assert.ok(tagA, 'repo-a must be listed')

  // Warm the model cache for repo-a, then reset recorded git spawns.
  await routes['repo-analysis-report'].handler({ body: { sessionId: 's1', tag: tagA } })
  spawnedArgs.length = 0

  const found = await routes['repo-analysis-search'].handler({ body: { sessionId: 's1', tag: tagA, q: 'alpha' } })
  assert.deepEqual(found.files.map(entry => entry.path), ['alpha.js'])
  assert.deepEqual(spawnedArgs, [], 'a materialized search needs no Git inspection')
  commit(repoA, ADA, 'add gamma', { 'gamma.js': 'export const gamma = 1\n' })
  const changed = await routes['repo-analysis-search'].handler({ body: { sessionId: 's1', tag: tagA, q: 'gamma' } })
  assert.deepEqual(changed.files.map(entry => entry.path), ['gamma.js'])
  assert.equal(
    spawnedArgs.some(args => args.some(arg => arg.includes('repo-b'))),
    false,
    `repo-analysis-search on repo-a must not spawn git for unrelated repo-b: ${JSON.stringify(spawnedArgs)}`,
  )
})

test('cachedView serves packed-refs repositories without spawning git and invalidates when a loose ref overrides it', { skip }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-packed-refs-')))
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }))

  const repo = join(work, 'packed-repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', 'main'])
  commit(repo, ADA, 'initial', { 'alpha.js': 'export const a = 1\n' })
  git(repo, ['pack-refs', '--all'])

  const spawnedArgs = []
  const fakeRt = {
    load: async () => {},
    chatOwners: new Map([['s1', 'b1']]),
    resolveAgent: async id => ({ id, session: { id, header: { cwd: work } } }),
    sessionFolder: () => work,
  }
  const routes = repoAnalysisRoutes(fakeRt, {
    spawn: (cmd, args, opts) => {
      spawnedArgs.push(args)
      return nodeSpawn(cmd, args, opts)
    },
  })

  const listed = await routes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
  const tag = listed.repos.find(entry => entry.name === 'packed-repo')?.tag
  assert.ok(tag)

  await routes['repo-analysis-report'].handler({ body: { sessionId: 's1', tag } })
  spawnedArgs.length = 0

  const hit = await routes['repo-analysis-search'].handler({ body: { sessionId: 's1', tag, q: 'alpha' } })
  assert.deepEqual(hit.files.map(entry => entry.path), ['alpha.js'])
  assert.deepEqual(spawnedArgs, [], 'packed-refs repository must hit cachedView fast path with zero git spawns')

  // A new commit writes a loose refs/heads/main that overrides packed-refs and invalidates cachedView.
  commit(repo, ADA, 'add beta', { 'beta.js': 'export const b = 2\n' })
  const updated = await routes['repo-analysis-search'].handler({ body: { sessionId: 's1', tag, q: 'beta' } })
  assert.deepEqual(updated.files.map(entry => entry.path), ['beta.js'])
})

test('repo-analysis-tech coalesces concurrent cold manifest reads and skips memoization when a manifest blob is missing', { skip }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-tech-flight-')))
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }))

  const repo = join(work, 'tech-repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', 'main'])
  commit(repo, ADA, 'init package', {
    'package.json': JSON.stringify({ name: 'demo', dependencies: { express: '^5.0.0' } }),
    'index.js': 'export const ok = true\n',
  })

  let simulateMissing = true
  let batchChecks = 0
  let batchReads = 0
  let totalSpawns = 0
  let revParseHeads = 0
  let bothReady = Promise.withResolvers()
  const fakeRt = {
    load: async () => {},
    chatOwners: new Map([['s1', 'b1']]),
    resolveAgent: async id => ({ id, session: { id, header: { cwd: work } } }),
    sessionFolder: () => work,
  }
  const routes = repoAnalysisRoutes(fakeRt, {
    spawn: (cmd, args, opts) => {
      totalSpawns += 1
      const isRevParseHead = args.includes('rev-parse') && args.includes('HEAD')
      const isBatchCheck = args.some(arg => arg.startsWith('--batch-check'))
      const isBatch = args.includes('--batch')
      if (isBatchCheck) batchChecks += 1
      if (isBatch) batchReads += 1
      if (isRevParseHead) {
        const realChild = nodeSpawn(cmd, args, opts)
        realChild.on('close', () => {
          revParseHeads += 1
          if (revParseHeads >= 2) setTimeout(() => bothReady.resolve(), 25)
        })
        return realChild
      }
      if (isBatchCheck) {
        const child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.kill = () => {}
        let input = ''
        child.stdin = {
          on: () => {},
          end: (chunk = '') => {
            input += String(chunk)
            const lines = input.split('\n').map(s => s.trim()).filter(Boolean)
            void bothReady.promise.then(() => {
              if (simulateMissing) {
                // Simulate a partial clone whose package.json blob is not local yet.
                child.stdout.emit('data', Buffer.from(`${lines.map(oid => `${oid} missing`).join('\n')}\n`))
                child.emit('close', 0)
                return
              }
              const realChild = nodeSpawn(cmd, args, opts)
              realChild.stdout.on('data', d => child.stdout.emit('data', d))
              realChild.stderr.on('data', d => child.stderr.emit('data', d))
              realChild.on('close', (code, sig) => child.emit('close', code, sig))
              realChild.on('error', err => child.emit('error', err))
              realChild.stdin.end(input)
            })
          },
        }
        return child
      }
      return nodeSpawn(cmd, args, opts)
    },
  })

  const listed = await routes['repo-analysis-repos'].handler({ body: { sessionId: 's1' } })
  const tag = listed.repos.find(entry => entry.name === 'tech-repo')?.tag
  assert.ok(tag)
  // Warm model first so tech requests only race on manifest blob reads.
  await routes['repo-analysis-report'].handler({ body: { sessionId: 's1', tag } })

  const hasExpress = res => res.groups.some(g => g.items.some(i => i.name === 'Express'))

  // 1. Concurrent cold requests coalesce into one batch-check, and missing manifest prevents memoization.
  batchChecks = 0
  batchReads = 0
  revParseHeads = 0
  bothReady = Promise.withResolvers()
  const [partialA, partialB] = await Promise.all([
    routes['repo-analysis-tech'].handler({ body: { sessionId: 's1', tag } }),
    routes['repo-analysis-tech'].handler({ body: { sessionId: 's1', tag } }),
  ])
  assert.equal(batchChecks, 1, 'concurrent cold repo-analysis-tech requests must share a single flight')
  assert.equal(batchReads, 0)
  assert.equal(hasExpress(partialA), false)
  assert.equal(hasExpress(partialB), false)
  assert.equal(repoAnalysisInternalsOf(fakeRt).flights(), 0)

  // 2. Once the manifest blob becomes local (without moving HEAD), the next request re-reads it and caches model.tech.
  simulateMissing = false
  batchChecks = 0
  batchReads = 0
  revParseHeads = 0
  bothReady = Promise.withResolvers()
  const [fullA, fullB] = await Promise.all([
    routes['repo-analysis-tech'].handler({ body: { sessionId: 's1', tag } }),
    routes['repo-analysis-tech'].handler({ body: { sessionId: 's1', tag } }),
  ])
  assert.equal(batchChecks, 1, 'concurrent post-fetch tech requests must share a single flight')
  assert.equal(batchReads, 1)
  assert.equal(hasExpress(fullA), true, `expected Express in ${JSON.stringify(fullA.groups)}`)
  assert.equal(hasExpress(fullB), true)
  assert.equal(repoAnalysisInternalsOf(fakeRt).flights(), 0)

  // 3. Now that all selected manifests were present, model.tech is cached and subsequent reads spawn zero git processes.
  totalSpawns = 0
  const cached = await routes['repo-analysis-tech'].handler({ body: { sessionId: 's1', tag } })
  assert.equal(hasExpress(cached), true)
  assert.equal(totalSpawns, 0, 'cached model.tech must hit cachedView with zero git spawns')
})
