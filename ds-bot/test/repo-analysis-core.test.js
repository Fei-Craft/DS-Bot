import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { buildModel } from '../src/host/repo-analysis/analyze.js'
import { createFlights } from '../src/host/repo-analysis/flights.js'
import { GitError, abortedError, childEnv, createGitRunner, gitArgv, hostError, parseBlobs, probeGit, selectBlobs } from '../src/host/repo-analysis/git.js'
import { buildTechStack } from '../src/host/repo-analysis/techstack.js'

// The repository x-ray core without a window: what every git call runs with, what a failure
// becomes at the route boundary, how a blob read is bounded, that a model is built from one
// commit, and that a packageManager field adds to the count its lock file started.

const gitMissing = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return false
  } catch {
    return true
  }
})()
const skip = gitMissing ? 'git is not installed' : false

const ADA = { name: 'Ada', email: 'ada@example.test' }
const git = (root, args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' })

function commit(root, message, files) {
  for (const [rel, text] of Object.entries(files)) {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  const run = (...args) => execFileSync('git', [
    '-C', root,
    '-c', `user.name=${ADA.name}`,
    '-c', `user.email=${ADA.email}`,
    '-c', 'commit.gpgsign=false',
    ...args,
  ], { stdio: 'pipe' })
  run('add', '-A')
  run('commit', '-q', '--no-gpg-sign', '-m', message)
}

let repo
after(() => {
  if (repo !== undefined) rmSync(repo, { recursive: true, force: true, maxRetries: 5 })
})

test('every git call carries the hardening options', () => {
  const argv = gitArgv(['-C', '/repo', 'log', '--name-status', 'HEAD'])
  assert.deepEqual(argv.slice(0, 7), ['--no-optional-locks', '-c', 'log.showSignature=false', '-c', 'color.ui=false', '-c', 'log.diffMerges=off'])
  assert.deepEqual(argv.slice(7), ['-C', '/repo', 'log', '--name-status', 'HEAD'])
})

test('the child environment drops every spelling of a scrubbed or fixed name', () => {
  const source = {
    GIT_DIR: '/elsewhere',
    Git_Dir: '/elsewhere',
    git_trace: '1',
    GIT_TRACE2: '2',
    GIT_CONFIG_KEY_0: 'core.pager=sh',
    Git_Askpass: 'helper',
    Path: 'C:/bin',
    HOME: '/home/ada',
  }
  const env = childEnv(undefined, source)
  const names = Object.keys(env).map(name => name.toUpperCase())
  assert.equal(names.includes('GIT_DIR'), false)
  assert.equal(names.some(name => name.startsWith('GIT_TRACE')), false)
  assert.equal(names.includes('GIT_CONFIG_KEY_0'), false)
  // A fixed name appears once, with the runner's own value.
  assert.equal(names.filter(name => name === 'GIT_ASKPASS').length, 1)
  assert.equal(env.GIT_ASKPASS, '')
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.GIT_NO_LAZY_FETCH, '1')
  // Everything else passes through.
  assert.equal(env.HOME, '/home/ada')
  assert.equal(env.Path, 'C:/bin')
  // A caller cannot smuggle a fixed name in another spelling, or change its value.
  const smuggled = childEnv({ git_askpass: 'helper', GIT_NO_LAZY_FETCH: '0' }, source)
  assert.equal(smuggled.GIT_ASKPASS, '')
  assert.equal(smuggled.GIT_NO_LAZY_FETCH, '1')
  assert.equal(Object.keys(smuggled).some(name => name.toUpperCase() === 'GIT_ASKPASS' && name !== 'GIT_ASKPASS'), false)
})

test('the runner refuses anything but a read-only subcommand', async () => {
  const runner = createGitRunner({ spawn: () => { throw new Error('must not start') } })
  for (const args of [['fetch', 'origin'], ['-C', '/repo', 'push'], ['-c', 'core.pager=sh', 'clone', 'x']]) {
    await assert.rejects(() => runner.git(args), error => error instanceof GitError && error.code === 'forbidden')
  }
  assert.equal(runner.running, 0)
})

test('disposing a runner kills the git processes it started', async () => {
  const started = []
  const spawnImpl = () => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = { end() {} }
    child.killed = false
    child.kill = () => { child.killed = true }
    started.push(child)
    return child
  }
  const runner = createGitRunner({ spawn: spawnImpl })
  const pending = runner.git(['-C', '/repo', 'log', '--name-status', 'HEAD'], { timeout: 5_000 })
  assert.equal(runner.running, 1)
  runner.dispose()
  assert.equal(started[0].killed, true)
  assert.equal(runner.running, 0)
  started[0].emit('close', 1)
  await assert.rejects(pending, error => error instanceof GitError)
})

test('a git failure crosses the route boundary with the promised code', () => {
  assert.equal(hostError(new GitError('overflow', 'x')).code, 'bot/too-large')
  assert.equal(hostError(new GitError('timeout', 'x')).code, 'bot/timeout')
  assert.equal(hostError(new GitError('aborted', 'x')).code, 'bot/aborted')
  const own = Object.assign(new Error('x'), { code: 'bot/invalid' })
  assert.equal(hostError(own), own)
})

test('a blob read is planned inside its budget and never half-read', () => {
  const big = 'a'.repeat(40)
  const small = 'b'.repeat(40)
  // An object past the per-blob cap is skipped, and the next one is still read.
  assert.deepEqual(selectBlobs([[big, 'blob', String(600 * 1024)], [small, 'blob', '1024'], ['c'.repeat(40), 'commit', '10']], 2 * 1024 * 1024), [small])
  // The list stops at the first object that would carry the read past the budget.
  assert.deepEqual(selectBlobs([[small, 'blob', '1024'], [big, 'blob', '1024']], 1024 + small.length + 32), [small])
  assert.equal(parseBlobs(Buffer.from(`${small} blob 5\nhello\n`)).get(small), 'hello')
  // An object whose bytes are not all there is dropped, not truncated.
  assert.equal(parseBlobs(Buffer.from(`${small} blob 5\nhel`)).size, 0)
})

test('a model is built from one commit, whatever HEAD says now', { skip }, async () => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-core-')))
  git(repo, ['init', '-q', '-b', 'main'])
  commit(repo, 'first', { 'first.js': 'export const first = 1\n' })
  const first = git(repo, ['rev-parse', 'HEAD']).toString().trim()
  commit(repo, 'second', { 'later.js': 'export const later = 1\n' })
  const runner = createGitRunner()
  const pinned = await buildModel(repo, { run: runner.git, head: first })
  assert.equal(pinned.head, first)
  assert.deepEqual(pinned.commits.map(entry => entry.sha), [first])
  assert.equal(pinned.treeSet.has('later.js'), false)
  const now = await buildModel(repo, { run: runner.git })
  assert.equal(now.commits.length, 2)
  assert.equal(now.treeSet.has('later.js'), true)
})

test('the git probe answers, and a cancelled request takes it with it', async () => {
  const answering = (code) => () => {
    const child = new EventEmitter()
    child.killed = false
    child.kill = () => { child.killed = true }
    setTimeout(() => {
      if (code === 'error') child.emit('error', new Error('spawn failed'))
      else child.emit('close', code)
    }, 0)
    return child
  }
  assert.equal(await probeGit({ spawn: answering(0) }), true)
  assert.equal(await probeGit({ spawn: answering(1) }), false)
  assert.equal(await probeGit({ spawn: answering('error') }), false)

  // An already cancelled request never starts the probe.
  const cancelled = new AbortController()
  cancelled.abort()
  let started = 0
  await assert.rejects(
    () => probeGit({ signal: cancelled.signal, spawn: () => { started += 1; return new EventEmitter() } }),
    error => error instanceof GitError && error.code === 'aborted',
  )
  assert.equal(started, 0)

  // A probe that never answers is killed and answers `aborted` with the request.
  const hanging = new EventEmitter()
  hanging.killed = false
  hanging.kill = () => { hanging.killed = true }
  const controller = new AbortController()
  const pending = probeGit({ signal: controller.signal, spawn: () => hanging })
  controller.abort()
  await assert.rejects(pending, error => error instanceof GitError && error.code === 'aborted')
  assert.equal(hanging.killed, true)
})

test('a flight nobody waits for is unbound in the same tick', async () => {
  const flights = createFlights()
  const work = signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(abortedError()))
  })
  const flight = flights.start('k', work)
  const first = new AbortController()
  const second = new AbortController()
  const a = flights.join(flight, first.signal)
  const b = flights.join(flight, second.signal)
  assert.equal(flights.size(), 1)
  assert.equal(flights.get('k'), flight)
  first.abort()
  assert.equal(flights.size(), 1, 'one waiter is still waiting')
  second.abort()
  // Unbound synchronously with the last cancellation, not when the work settles.
  assert.equal(flights.size(), 0)
  assert.equal(flights.get('k'), undefined)
  await assert.rejects(a, error => error instanceof GitError && error.code === 'aborted')
  await assert.rejects(b, error => error instanceof GitError && error.code === 'aborted')
})

test('a new flight for a key is not removed by the old one settling', async () => {
  const flights = createFlights()
  let settleOld
  const old = flights.start('k', signal => new Promise((resolve, reject) => {
    settleOld = { resolve, reject }
    signal.addEventListener('abort', () => reject(abortedError()))
  }))
  const controller = new AbortController()
  const waiting = flights.join(old, controller.signal)
  controller.abort()
  assert.equal(flights.size(), 0)
  // The next caller starts fresh work, and the abandoned flight settling leaves it registered.
  let resolveNew
  const next = flights.start('k', () => new Promise(resolve => { resolveNew = resolve }))
  assert.equal(flights.get('k'), next)
  settleOld.reject(abortedError())
  await assert.rejects(waiting, error => error.code === 'aborted')
  assert.equal(flights.get('k'), next)
  assert.equal(flights.size(), 1)
  resolveNew('done')
  assert.equal(await flights.join(next), 'done')
  assert.equal(flights.size(), 0)
  assert.equal(flights.started(), 2)
})

test('a caller never joins a flight that is already abandoned', async () => {
  const flights = createFlights()
  const flight = flights.start('k', signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(abortedError()))
  }))
  const controller = new AbortController()
  const waiting = flights.join(flight, controller.signal)
  controller.abort()
  await assert.rejects(waiting, error => error.code === 'aborted')
  assert.equal(flights.get('k'), undefined)
})

test('a packageManager field adds to the count its lock file started', () => {
  const oid = 'a'.repeat(40)
  const tree = [
    { path: 'package.json', oid, mode: '100644' },
    { path: 'yarn.lock', oid: 'b'.repeat(40), mode: '100644' },
  ]
  const blobs = new Map([[oid, JSON.stringify({ name: 'demo', packageManager: 'yarn@1.22.0' })]])
  assert.deepEqual(buildTechStack(tree, blobs, [{ path: 'package.json', oid }]).packageManagers, [{ name: 'Yarn', n: 2 }])

  const bunOid = 'c'.repeat(40)
  const bunTree = [
    { path: 'package.json', oid: bunOid, mode: '100644' },
    { path: 'bun.lockb', oid: 'd'.repeat(40), mode: '100644' },
  ]
  const bunBlobs = new Map([[bunOid, JSON.stringify({ name: 'demo', packageManager: 'bun@1.1.0' })]])
  assert.deepEqual(buildTechStack(bunTree, bunBlobs, [{ path: 'package.json', oid: bunOid }]).packageManagers, [{ name: 'Bun', n: 2 }])
})
