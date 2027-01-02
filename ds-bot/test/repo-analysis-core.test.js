import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter, getEventListeners } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { after, test } from 'node:test'
import { MAX_FILE_ENTRIES, MAX_STREAM_BYTES, buildModel, buildReport, fileDetail, personDetail, search } from '../src/host/repo-analysis/analyze.js'
import { MAX_MONTH_BUCKETS, buildDescs, isProcessPath, typeOf, mapView, maxTs, minusMonths, ym, ymLabel } from '../src/host/repo-analysis/codemap.js'
import { createFlights } from '../src/host/repo-analysis/flights.js'
import { GitError, abortedError, childEnv, createGitRunner, friendlyGitError, gitArgv, hostError, parseBlobs, probeGit, resolveGitExecutable, selectBlobs } from '../src/host/repo-analysis/git.js'
import { buildTechStack } from '../src/host/repo-analysis/techstack.js'
import { isSingleMemberPrivateGroup, parseGitConfigIncludes } from '../src/host/repo-analysis.js'

// The repository x-ray core without a window: what every git call runs with, what a failure
// becomes at the route boundary, how a blob read is bounded, that a model is built from one
// commit, and that a packageManager field adds to the count its lock file started.

const findGit = () => 'git'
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
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null'
  assert.deepEqual(argv.slice(0, 19), [
    '--no-optional-locks',
    '-c', 'log.showSignature=false',
    '-c', 'color.ui=false',
    '-c', 'log.diffMerges=off',
    '-c', 'mailmap.file=',
    '-c', 'mailmap.blob=',
    '-c', 'log.mailmap=false',
    '-c', `diff.orderFile=${nullDev}`,
    '-c', 'core.attributesFile=',
    '-c', 'core.excludesFile=',
  ])
  assert.deepEqual(argv.slice(19), ['-C', '/repo', 'log', '--name-status', 'HEAD'])
})

test('Git probe and runner use the resolved executable and do not override cwd', { skip }, async () => {
  const executable = resolveGitExecutable()
  assert.ok(executable && isAbsolute(executable))
  const calls = []
  const spawn = (cmd, args, options) => {
    calls.push({ cmd, options })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    queueMicrotask(() => child.emit('close', 0))
    return child
  }
  assert.equal(await probeGit({ spawn }), true)
  await createGitRunner({ spawn }).git(['rev-parse', 'HEAD'])
  assert.equal(calls.length, 2)
  assert.ok(calls.every(({ cmd, options }) => cmd === executable && options.cwd === undefined))
  assert.equal(await probeGit({ spawn, findGit: () => undefined }), false)
  await assert.rejects(createGitRunner({ spawn, findGit: () => undefined }).git(['rev-parse', 'HEAD']), { code: 'git_missing' })
  assert.equal(calls.length, 2)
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
  const runner = createGitRunner({ findGit, spawn: () => { throw new Error('must not start') } })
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
  const runner = createGitRunner({ findGit, spawn: spawnImpl })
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
  assert.equal(await probeGit({ findGit, spawn: answering(0) }), true)
  assert.equal(await probeGit({ findGit, spawn: answering(1) }), false)
  assert.equal(await probeGit({ findGit, spawn: answering('error') }), false)

  // An already cancelled request never starts the probe.
  const cancelled = new AbortController()
  cancelled.abort()
  let started = 0
  await assert.rejects(
    () => probeGit({ findGit, signal: cancelled.signal, spawn: () => { started += 1; return new EventEmitter() } }),
    error => error instanceof GitError && error.code === 'aborted',
  )
  assert.equal(started, 0)

  // A probe that never answers is killed and answers `aborted` with the request.
  const hanging = new EventEmitter()
  hanging.killed = false
  hanging.kill = () => { hanging.killed = true }
  const controller = new AbortController()
  const pending = probeGit({ findGit, signal: controller.signal, spawn: () => hanging })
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

test('Python manifests keep extras and parse the setuptools options block', () => {
  const manifests = [
    { path: 'pyproject.toml', oid: 'a'.repeat(40) },
    { path: 'setup.cfg', oid: 'b'.repeat(40) },
  ]
  const blobs = new Map([
    [manifests[0].oid, '[project]\ndependencies = [\n  "widget[standard]", # first item\n  \'another-widget>=2\',\n]\n'],
    [manifests[1].oid, '[options]\ninstall_requires = inline-widget\n  cfg-widget[extra]>=1\n  later-widget\npackages = find:\n  ignored-package\n[other]\ninstall_requires = ignored-option\n'],
  ])
  const tech = buildTechStack(manifests, blobs, manifests)
  assert.deepEqual(tech.otherDeps.map(dep => dep.name).sort(), [
    'another-widget', 'cfg-widget', 'inline-widget', 'later-widget', 'widget',
  ])
  assert.deepEqual(buildTechStack([], new Map(), []).otherDeps, [])
})

test('setup.cfg separates inline packages and skips file directives and environment markers', () => {
  const tree = [{ path: 'setup.cfg', oid: 'a'.repeat(40) }]
  const deps = value => buildTechStack(tree, new Map([[tree[0].oid, `[options]\ninstall_requires = ${value}`]]), tree).otherDeps.map(d => d.name).sort()
  assert.deepEqual(deps('file: requirements.txt'), [])
  assert.deepEqual(deps('first-widget; second-widget[extra]>=1;third-widget'), ['first-widget', 'second-widget', 'third-widget'])
  assert.deepEqual(deps('first-widget; (python_version < "3.11")'), ['first-widget'])
  assert.deepEqual(deps('\n  first-widget; python_version < "3.9"\n  second-widget; custom_marker == "1"'), ['first-widget', 'second-widget'])
})

test('source paths keep their type even when named after release documents', () => {
  for (const name of ['history', 'changes', 'notice', 'release', 'changelog', 'release-notes']) {
    for (const path of [`src/${name}.ts`, `src/${name}/index.ts`]) {
      assert.equal(typeOf(path), 'ts', path)
      assert.equal(isProcessPath(path), false, path)
    }
  }
  for (const path of ['NOTICE', 'HISTORY.rst', 'CHANGES.md', 'release-notes/v1.md']) assert.equal(typeOf(path), 'doc')
  for (const path of ['HISTORY.rst', 'CHANGES.md', 'release-notes/v1.md']) assert.equal(isProcessPath(path), true)
})

test('future commits neither wake a dormant repository nor leak into totals, contributors, or drill-downs', () => {
  const now = 1_797_724_800
  const old = 1_500_000_000
  const path = 'a.ts'
  const commit = { sha: '1'.repeat(40), subj: 'real work', a: 0, ad: '2017-07-14', ct: old, at: old, files: [0, 77] }
  const futureHead = { sha: 'f'.repeat(40), subj: 'future head', a: 0, ad: '2099-01-01', ct: now + 1, at: now + 1, files: [0, 77] }
  const model = {
    paths: [path], tree: [{ path }], treeSet: new Set([path]), pathIdx: new Map([[path, 0]]), pathCount: [501],
    ids: { merged: { names: ['Ada'], idOf: [0], bot: [false], aliases: [[]] } },
    // git log emits newest (HEAD) first, so a future-dated HEAD sits at index 0.
    commits: [futureHead, ...Array(500).fill(commit)],
  }
  const report = buildReport(model, { now })
  assert.equal(report.vitals.commits, 500)
  assert.equal(report.vitals.anchorFallback, true)
  assert.equal(report.vitals.since, minusMonths(old, 12))
  assert.equal(report.vitals.windowCommits, 500)
  assert.equal(report.busFactor.active3m, 0)
  assert.equal(report.contributors[0].commits, 500)
  assert.equal(report.contributors[0].last, '2017-07-14')

  const file = fileDetail(model, path, { now })
  assert.equal(file.total, 500)
  assert.equal(file.owners[0].commits, 500)
  assert.equal(file.commits[0].date, '2017-07-14')
  assert.equal(file.commits.some(c => c.sha === futureHead.sha), false)

  const person = personDetail(model, 'Ada', { now })
  assert.equal(person.commits, 500)
  assert.equal(person.last, '2017-07-14')
  assert.equal(person.recent[0].date, '2017-07-14')
  assert.equal(person.recent.some(c => c.sha === futureHead.sha), false)

  const found = search(model, 'a', { now })
  assert.equal(found.files[0].count, 500)
  assert.equal(found.people[0].commits, 500)

  const view = mapView(model, { now, range: 12 })
  assert.equal(view.latest, old)
  assert.equal(view.totals.commits, 500)
  assert.equal(view.focusInfo.loss, 1)
  assert.equal(mapView(model, { now: now + 1, range: 12 }).focusInfo.loss, 0)
})

test('git() uses ignore stdin without input and handles stdin EPIPE without crashing', async () => {
  const stdios = []
  const spawnImpl = (_cmd, _args, options) => {
    stdios.push(options.stdio)
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    if (options.stdio[0] === 'pipe') {
      const stdin = new EventEmitter()
      stdin.end = () => {
        // Simulate git exiting before draining stdin, emitting EPIPE on child.stdin.
        stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
        queueMicrotask(() => {
          child.stderr.emit('data', Buffer.from('fatal: not a git repository\n'))
          child.emit('close', 128)
        })
      }
      child.stdin = stdin
    } else {
      child.stdin = null
    }
    if (options.stdio[0] === 'ignore') {
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('ok\n'))
        child.emit('close', 0)
      })
    }
    return child
  }

  const runner = createGitRunner({ findGit, spawn: spawnImpl })
  const out = await runner.git(['-C', '/repo', 'rev-parse', 'HEAD'])
  assert.equal(out.trim(), 'ok')
  assert.deepEqual(stdios[0], ['ignore', 'pipe', 'pipe'])

  await assert.rejects(
    () => runner.git(['-C', '/repo', 'cat-file', '--batch-check'], { input: `${'a'.repeat(40)}\n`.repeat(1000) }),
    error => error instanceof GitError && error.code === 'not_repo',
  )
  assert.deepEqual(stdios[1], ['pipe', 'pipe', 'pipe'])
})

test('git() survives real EPIPE when git exits early on large stdin input', { skip }, async (t) => {
  const notRepo = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-epipe-')))
  t.after(() => rmSync(notRepo, { recursive: true, force: true, maxRetries: 5 }))
  const runner = createGitRunner()
  // > 800 KiB exceeds OS pipe buffers so a dying git triggers a real kernel EPIPE.
  const largeInput = `${'a'.repeat(40)}\n`.repeat(20_000)
  await assert.rejects(
    () => runner.git(['-C', notRepo, 'cat-file', '--batch-check'], { input: largeInput }),
    error => error instanceof GitError && error.code === 'not_repo',
  )
  assert.equal(runner.running, 0)
})

test('mapView and buildReport bound month buckets for extreme commit timestamps', { skip }, async (t) => {
  const skewed = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-skewed-')))
  t.after(() => rmSync(skewed, { recursive: true, force: true, maxRetries: 5 }))
  git(skewed, ['init', '-q', '-b', 'main'])

  const commitAt = (file, content, msg, epochSec) => {
    writeFileSync(join(skewed, file), content)
    const env = { ...process.env, GIT_AUTHOR_DATE: `@${epochSec} +0000`, GIT_COMMITTER_DATE: `@${epochSec} +0000` }
    execFileSync('git', ['-C', skewed, 'add', '-A'], { stdio: 'pipe', env })
    execFileSync('git', [
      '-C', skewed,
      '-c', `user.name=${ADA.name}`,
      '-c', `user.email=${ADA.email}`,
      '-c', 'commit.gpgsign=false',
      'commit', '-q', '--no-gpg-sign', '-m', msg,
    ], { stdio: 'pipe', env })
  }

  // Mix Unix epoch 0, a normal recent date, year 9999, and year ~275000.
  commitAt('a.js', 'export const a = 1\n', 'epoch', 0)
  commitAt('a.js', 'export const a = 2\n', 'recent', 1_750_000_000)
  commitAt('a.js', 'export const a = 3\n', 'year 9999', 253_402_214_400)
  commitAt('b.js', 'export const b = 1\n', 'year 275000', 8_615_000_000_000)

  const runner = createGitRunner()
  const model = await buildModel(skewed, { run: runner.git })
  const now = 1_797_724_800 // 2026-12-20T00:00:00Z
  const expectedMaxMonth = ymLabel(ym(1_750_000_000))

  const t0 = performance.now()
  const view = mapView(model, { now })
  const report = buildReport(model, { now })
  const elapsedMs = performance.now() - t0

  assert.equal(elapsedMs < 2000, true, `expected fast bounded run, took ${elapsedMs.toFixed(1)}ms`)
  assert.equal(view.months.length > 0 && view.months.length <= MAX_MONTH_BUCKETS, true, `mapView months=${view.months.length}`)
  assert.equal(view.months[view.months.length - 1], expectedMaxMonth)
  assert.equal(view.focusInfo.m.length, view.months.length)
  assert.equal(view.focusInfo.mo.length, view.months.length)
  // Out-of-window commits must not write a `-1` key onto the `mo` array.
  assert.equal(Object.hasOwn(view.focusInfo.mo, '-1'), false)

  assert.equal(report.momentum.months.length > 0 && report.momentum.months.length <= MAX_MONTH_BUCKETS, true, `report months=${report.momentum.months.length}`)
  assert.equal(report.momentum.months[report.momentum.months.length - 1].m, ymLabel(ym(now)))
  assert.equal(report.vitals.first, '1970-01-01')
  assert.equal(report.vitals.latest, '2025-06-15')
  // Far-future commits must not sneak into the 365-day daily activity map.
  assert.equal(Object.keys(report.activity.daily).some(d => d.startsWith('9999') || d.startsWith('274968')), false)
})

test('buildReport and personDetail handle out-of-order author dates without empty momentum', () => {
  const path = 'src/app.js'
  const oid = 'a'.repeat(40)
  // commits[0].ad ('2025-02-10') < commits[commits.length - 1].ad ('2025-05-20'), as happens after rebase/cherry-pick.
  const commits = [
    { sha: '1'.repeat(40), a: 0, ad: '2025-02-10', at: 1_739_145_600, ct: 1_748_000_000, merge: false, subj: 'rebased feb', files: Int32Array.from([0, 77]), fix: false, fire: false },
    { sha: '2'.repeat(40), a: 0, ad: '2025-01-15', at: 1_736_899_200, ct: 1_747_900_000, merge: false, subj: 'earliest jan', files: Int32Array.from([0, 65]), fix: false, fire: false },
    { sha: '3'.repeat(40), a: 0, ad: '2025-03-05', at: 1_741_132_800, ct: 1_747_800_000, merge: false, subj: 'mar work', files: Int32Array.from([0, 77]), fix: false, fire: false },
    { sha: '4'.repeat(40), a: 0, ad: '2025-05-20', at: 1_747_699_200, ct: 1_747_700_000, merge: false, subj: 'latest may', files: Int32Array.from([0, 77]), fix: false, fire: false },
  ]
  const authors = [{ name: 'Ada', email: 'ada@example.test' }]
  const model = {
    head: '1'.repeat(40),
    branch: 'main',
    branches: 1,
    authors,
    paths: [path],
    pathCount: Int32Array.from([4]),
    pathIdx: new Map([[path, 0]]),
    commits,
    tree: [{ path, oid, mode: '100644' }],
    treeSet: new Set([path]),
    builtAt: Date.now(),
    ids: {
      raw: { idOf: Int32Array.from([0]), names: ['Ada'], bot: [false], mode: 'raw' },
      merged: { idOf: Int32Array.from([0]), names: ['Ada'], bot: [false], aliases: [[]], mode: 'merged' },
    },
  }
  const now = 1_750_000_000 // 2025-06-15
  const report = buildReport(model, { now })
  assert.equal(report.vitals.first, '2025-01-15')
  assert.equal(report.vitals.latest, '2025-05-20')
  assert.deepEqual(report.momentum.months, [
    { m: '2025-01', n: 1 },
    { m: '2025-02', n: 1 },
    { m: '2025-03', n: 1 },
    { m: '2025-04', n: 0 },
    { m: '2025-05', n: 1 },
    { m: '2025-06', n: 0 },
  ])
  const inactive = buildReport(model, { now: new Date(2025, 8, 15).getTime() / 1000 })
  assert.deepEqual(inactive.momentum.months.slice(-4), [
    { m: '2025-06', n: 0 }, { m: '2025-07', n: 0 }, { m: '2025-08', n: 0 }, { m: '2025-09', n: 0 },
  ])
  assert.equal(inactive.momentum.trend, 'declining')
  assert.equal(inactive.momentum.partialMonth, '2025-09')
  assert.equal(report.contributors[0].first, '2025-01-15')
  assert.equal(report.contributors[0].last, '2025-05-20')

  const person = personDetail(model, 'Ada')
  assert.equal(person.first, '2025-01-15')
  assert.equal(person.last, '2025-05-20')
})

test('month-end cutoffs round down only when the target month is shorter', () => {
  const at = (year, month, day) => new Date(year, month - 1, day, 12).getTime() / 1000
  assert.equal(minusMonths(at(2025, 5, 31), 3), at(2025, 2, 28))
  assert.equal(minusMonths(at(2024, 5, 31), 3), at(2024, 2, 29))
  assert.equal(minusMonths(at(2025, 1, 15), 2), at(2024, 11, 15))
})

test('buildModel does not retain an abort listener when ref listing rejects', async () => {
  const { signal } = new AbortController()
  const error = new Error('ref listing failed')
  const run = async (args) => {
    if (args.includes('rev-list')) return '1\n'
    if (args.includes('symbolic-ref')) return 'main\n'
    if (args.includes('for-each-ref')) throw error
    assert.fail('unexpected git command')
  }
  await assert.rejects(buildModel('/virtual-repo', { run, signal, head: 'a'.repeat(40) }), error)
  assert.deepEqual(getEventListeners(signal, 'abort'), [])
})

test('buildModel decodes multi-byte UTF-8 characters split across streaming stdout chunks', async () => {
  const head = 'a'.repeat(40)
  const sep = '\x1f'
  const authorName = '张伟'
  const subject = '修复中文编码边界'
  const cjkPath = 'src/目录/中文模块.js'
  const emojiPath = 'src/🚀.js'
  // Intentionally omit the last NUL to also test decoder.end() flushing.
  const payload = Buffer.from(
    `\0${head}${sep}${authorName}${sep}wei@example.test${sep}2025-06-01${sep}1748736000${sep}1748736000${sep}${sep}${subject}\0`
    + `\nA\0${cjkPath}\0`
    + `R100\0old.js\0${emojiPath}`,
    'utf8',
  )
  // Cut directly inside multi-byte UTF-8 sequences: byte 1 of '张', byte 2 of '编', byte 1 of '目', byte 2 of '🚀'.
  const cut1 = payload.indexOf(Buffer.from('张', 'utf8')) + 1
  const cut2 = payload.indexOf(Buffer.from('编', 'utf8')) + 2
  const cut3 = payload.indexOf(Buffer.from('目', 'utf8')) + 1
  const cut4 = payload.indexOf(Buffer.from('🚀', 'utf8')) + 2
  const chunks = [
    payload.subarray(0, cut1),
    payload.subarray(cut1, cut2),
    payload.subarray(cut2, cut3),
    payload.subarray(cut3, cut4),
    payload.subarray(cut4),
  ]

  const run = async (args, opts = {}) => {
    const cmd = args.find(a => ['rev-parse', 'rev-list', 'symbolic-ref', 'for-each-ref', 'log', 'ls-tree'].includes(a))
    if (cmd === 'rev-parse') return `${head}\n`
    if (cmd === 'rev-list') return '1\n'
    if (cmd === 'symbolic-ref') return 'main\n'
    if (cmd === 'for-each-ref') return 'refs/heads/main\n'
    if (cmd === 'log' && opts.onStdout) {
      for (const chunk of chunks) opts.onStdout(chunk)
      return ''
    }
    if (cmd === 'log') return ''
    if (cmd === 'ls-tree') return `100644 blob ${'b'.repeat(40)}\t${cjkPath}\0` + `100644 blob ${'c'.repeat(40)}\t${emojiPath}\0`
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  }

  const model = await buildModel('/virtual-repo', { run, head })
  assert.equal(model.authors[0].name, authorName)
  assert.equal(model.commits[0].subj, subject)
  assert.deepEqual(model.paths, [cjkPath, emojiPath])
  assert.equal(model.treeSet.has(cjkPath), true)
  assert.equal(model.treeSet.has(emojiPath), true)
  assert.equal(JSON.stringify({ authors: model.authors, paths: model.paths, subj: model.commits[0].subj }).includes('\uFFFD'), false)
})

test('buildModel aborts with bot/too-large when maxFileEntries or streamLimit is exceeded', { skip }, async (t) => {
  const head = 'a'.repeat(40)
  const sep = '\x1f'
  // 20 commits touching only 5 unique paths (well below MAX_COMMITS and MAX_PATHS),
  // producing 100 changed-file entries total.
  const lines = []
  for (let i = 0; i < 20; i++) {
    const sha = String(i).padStart(40, '0')
    lines.push('', `${sha}${sep}Ada${sep}ada@example.test${sep}2025-06-01${sep}1748736000${sep}1748736000${sep}${sep}commit ${i}`)
    for (let j = 0; j < 5; j++) lines.push(j === 0 ? '\nM' : 'M', `src/file-${j}.js`)
  }
  const logBuf = Buffer.from(`${lines.join('\0')}\0`, 'utf8')

  let sawStreamLimit
  let abortedOnEntries = false
  const makeRun = () => async (args, opts = {}) => {
    const cmd = args.find(a => ['rev-parse', 'rev-list', 'symbolic-ref', 'for-each-ref', 'log', 'ls-tree'].includes(a))
    if (cmd === 'rev-parse') return `${head}\n`
    if (cmd === 'rev-list') return '20\n'
    if (cmd === 'symbolic-ref') return 'main\n'
    if (cmd === 'for-each-ref') return 'refs/heads/main\n'
    if (cmd === 'log' && opts.onStdout) {
      sawStreamLimit = opts.streamLimit
      // Stream in small chunks so abort can stop mid-stream.
      for (let off = 0; off < logBuf.length; off += 64) {
        if (opts.signal?.aborted) {
          abortedOnEntries = true
          throw abortedError()
        }
        opts.onStdout(logBuf.subarray(off, off + 64))
      }
      if (opts.signal?.aborted) {
        abortedOnEntries = true
        throw abortedError()
      }
      return ''
    }
    if (cmd === 'log') return ''
    if (cmd === 'ls-tree') return ''
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  }

  // Exceeding global changed-file entry budget aborts streaming and throws bot/too-large.
  assert.equal(MAX_FILE_ENTRIES > 0, true)
  await assert.rejects(
    () => buildModel('/virtual-repo', { run: makeRun(), head, maxFileEntries: 25 }),
    error => error?.code === 'bot/too-large',
  )
  assert.equal(sawStreamLimit, MAX_STREAM_BYTES)
  assert.equal(abortedOnEntries, true)

  // Exceeding streamLimit in buildModel aborts and throws bot/too-large.
  abortedOnEntries = false
  await assert.rejects(
    () => buildModel('/virtual-repo', { run: makeRun(), head, streamLimit: 256 }),
    error => error?.code === 'bot/too-large',
  )
  assert.equal(sawStreamLimit, 256)
  assert.equal(abortedOnEntries, true)

  // End-to-end against real git runner: streamLimit overflow kills git and surfaces bot/too-large.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-streamlimit-')))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  git(dir, ['init', '-q', '-b', 'main'])
  commit(dir, 'first commit with enough metadata to exceed 64 bytes', { 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 2\n' })
  const runner = createGitRunner()
  await assert.rejects(
    () => buildModel(dir, { run: runner.git, streamLimit: 64 }),
    error => error?.code === 'bot/too-large',
  )
  assert.equal(runner.running, 0)
})

test('buildModel ignores untrusted repo mailmap.file config and symlinked .mailmap', { skip }, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-mailmap-')))
  const ext = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-mailmap-ext-')))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(ext, { recursive: true, force: true, maxRetries: 5 })
  })
  const extMailmap = join(ext, 'secret.mailmap')
  writeFileSync(extMailmap, 'Mapped Secret <mapped@outside.test> <ada@example.test>\n')

  git(dir, ['init', '-q', '-b', 'main'])
  commit(dir, 'initial commit', { 'a.js': 'export const a = 1\n' })
  execFileSync('git', ['-C', dir, 'config', '--local', 'mailmap.file', extMailmap], { stdio: 'pipe' })
  execFileSync('git', ['-C', dir, 'config', '--local', 'diff.orderFile', join(ext, 'nonexistent-orderfile')], { stdio: 'pipe' })
  execFileSync('git', ['-C', dir, 'config', '--local', 'core.attributesFile', join(ext, 'nonexistent-attrs')], { stdio: 'pipe' })
  execFileSync('git', ['-C', dir, 'config', '--local', 'core.excludesFile', join(ext, 'nonexistent-excludes')], { stdio: 'pipe' })
  try { symlinkSync(extMailmap, join(dir, '.mailmap'), 'file') } catch {}

  const runner = createGitRunner()
  const model = await buildModel(dir, { run: runner.git })
  assert.equal(model.authors[0].name, 'Ada')
  assert.equal(model.authors[0].email, 'ada@example.test')
})

test('friendlyGitError scrubs host filesystem paths and credentials from git stderr', async () => {
  const fixtureRoot = '/test-fixtures/repo'
  const cases = [
    [`fatal: bad config line 1 in file ${fixtureRoot}/secret/.git/config\n`, [fixtureRoot, 'secret']],
    [`fatal: bad config line 1 in file ${fixtureRoot}/My Projects/secret/.git/config\n`, [fixtureRoot, 'My Projects', 'secret']],
    [`error: unable to open '${fixtureRoot}/secret/.git/objects/pack/pack-1.idx': Permission denied\n`, [fixtureRoot, 'secret']],
    ['fatal: cannot open C:\\Users\\Alice\\My Repo\\.git\\config: Permission denied\n', ['C:\\Users', 'Alice', 'My Repo']],
    ['fatal: unable to open \\\\server\\share\\secret\\.git\\config\n', ['server', 'share', 'secret']],
    [`fatal: failed to read file://${fixtureRoot}/secret/repo.git\n`, [fixtureRoot, 'secret']],
    ['fatal: Authentication failed for https://token:secret@github.com/org/repo.git\n', ['token:secret@']],
    ['fatal: Authentication failed for ssh://alice@host.example/repo.git\n', ['alice@']],
  ]
  for (const [stderr, forbidden] of cases) {
    const msg = friendlyGitError(stderr)
    for (const needle of forbidden) {
      assert.equal(msg.includes(needle), false, `expected "${needle}" to be scrubbed from "${msg}"`)
    }
  }
  assert.equal(friendlyGitError('fatal: bad object refs/heads/main\n'), 'fatal: bad object refs/heads/main')

  // Verify the runner itself surfaces the scrubbed message on git exit failure.
  const spawnImpl = () => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = null
    child.kill = () => {}
    queueMicrotask(() => {
      child.stderr.emit('data', Buffer.from(`fatal: bad config line 1 in file ${fixtureRoot}/secret/.git/config\n`))
      child.emit('close', 128)
    })
    return child
  }
  const runner = createGitRunner({ findGit, spawn: spawnImpl })
  await assert.rejects(
    () => runner.git(['-C', '/repo', 'rev-parse', 'HEAD']),
    error => error instanceof GitError && !error.message.includes(fixtureRoot) && error.message.includes('<path>'),
  )
})

test('buildTechStack and mapView ignore Object.prototype keys like constructor and __proto__', () => {
  const pkgOid = 'a'.repeat(40)
  const tree = [
    { path: 'weird.constructor', oid: '1'.repeat(40), mode: '100644' },
    { path: 'bad.__proto__', oid: '2'.repeat(40), mode: '100644' },
    { path: 'constructor/index.js', oid: '3'.repeat(40), mode: '100644' },
    { path: '__proto__/index.js', oid: '4'.repeat(40), mode: '100644' },
    { path: 'package.json', oid: pkgOid, mode: '100644' },
  ]
  const blobs = new Map([[pkgOid, JSON.stringify({
    name: 'proto-test',
    packageManager: 'constructor@1.0.0',
    dependencies: { constructor: '1.0.0', toString: '1.0.0', valueOf: '1.0.0', react: '^19.0.0' },
  })]])
  const tech = buildTechStack(tree, blobs, [{ path: 'package.json', oid: pkgOid }])
  assert.deepEqual(tech.languages.map(l => l.name), ['JavaScript'])
  assert.deepEqual(tech.packageManagers, [{ name: 'constructor', n: 1 }])
  const otherNames = tech.otherDeps.map(d => d.name).sort()
  assert.deepEqual(otherNames, ['constructor', 'toString', 'valueOf'])

  const paths = tree.map(t => t.path)
  const pathIdx = new Map(paths.map((p, i) => [p, i]))
  const model = {
    head: 'a'.repeat(40),
    branch: 'main',
    branches: 1,
    authors: [{ name: 'Ada', email: 'ada@example.test' }],
    paths,
    pathCount: Int32Array.from([1, 1, 1, 1, 1]),
    pathIdx,
    commits: [{
      sha: 'a'.repeat(40),
      a: 0,
      ad: '2025-06-01',
      at: 1_748_736_000,
      ct: 1_748_736_000,
      merge: false,
      subj: 'init',
      files: Int32Array.from([0, 65, 1, 65, 2, 65, 3, 65, 4, 65]),
      fix: false,
      fire: false,
    }],
    tree,
    treeSet: new Set(paths),
    builtAt: Date.now(),
    ids: {
      raw: { idOf: Int32Array.from([0]), names: ['Ada'], bot: [false], mode: 'raw' },
      merged: { idOf: Int32Array.from([0]), names: ['Ada'], bot: [false], aliases: [[]], mode: 'merged' },
    },
  }
  // Test both a plain `{}` descs object (with Object.prototype) and buildDescs output.
  for (const descs of [{}, buildDescs([], new Map())]) {
    const view = mapView(model, { descs, now: 1_750_000_000 })
    for (const block of view.blocks) {
      assert.equal(block.desc, null, `block ${block.path} desc must be null`)
    }
    const protoFocus = mapView(model, { focus: '__proto__', descs, now: 1_750_000_000 })
    assert.equal(protoFocus.focusInfo.desc, null)
    const ctorFocus = mapView(model, { focus: 'constructor', descs, now: 1_750_000_000 })
    assert.equal(ctorFocus.focusInfo.desc, null)
  }
})

test('buildModel accepts 64-hex SHA-256 Git object IDs', async (t) => {
  const head = 'a'.repeat(64)
  const blobOid = 'b'.repeat(64)
  const sep = '\x1f'
  const run = async (args, opts = {}) => {
    const cmd = args.find(a => ['rev-parse', 'rev-list', 'symbolic-ref', 'for-each-ref', 'log', 'ls-tree'].includes(a))
    if (cmd === 'rev-parse') return `${head}\n`
    if (cmd === 'rev-list') return '1\n'
    if (cmd === 'symbolic-ref') return 'main\n'
    if (cmd === 'for-each-ref') return 'refs/heads/main\n'
    if (cmd === 'log' && opts.onStdout) {
      opts.onStdout(Buffer.from(`\0${head}${sep}Ada${sep}ada@example.test${sep}2025-06-01${sep}1748736000${sep}1748736000${sep}${sep}sha256 init\0\nA\0index.js\0`, 'utf8'))
      return ''
    }
    if (cmd === 'log') return ''
    if (cmd === 'ls-tree') return `100644 blob ${blobOid}\tindex.js\0`
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  }
  const model = await buildModel('/virtual-sha256', { run })
  assert.equal(model.head, head)
  assert.equal(model.commits[0].sha, head)
  assert.equal(model.tree[0].oid, blobOid)

  // Also test against a real `--object-format=sha256` repo when the installed git supports it.
  if (!gitMissing) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-repo-analysis-sha256-')))
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
    let sha256Supported = false
    try {
      git(dir, ['init', '-q', '--object-format=sha256', '-b', 'main'])
      sha256Supported = true
    } catch {}
    if (sha256Supported) {
      commit(dir, 'sha256 real commit', { 'main.js': 'export const ok = 1\n' })
      const runner = createGitRunner()
      const realModel = await buildModel(dir, { run: runner.git })
      assert.match(realModel.head, /^[0-9a-f]{64}$/)
      assert.equal(realModel.commits.length, 1)
    }
  }
})

test('mapView and buildReport handle deeply nested trees without call stack overflow', () => {
  const deepPath = `${Array.from({ length: 6000 }, () => 'd').join('/')}/leaf.js`
  const paths = [deepPath, 'index.js']
  const model = {
    head: 'a'.repeat(40),
    branch: 'main',
    branches: 1,
    authors: [{ name: 'Ada', email: 'ada@example.test' }],
    paths,
    pathCount: Int32Array.from([1, 1]),
    pathIdx: new Map([[deepPath, 0], ['index.js', 1]]),
    commits: [{
      sha: 'a'.repeat(40),
      a: 0,
      ad: '2025-06-01',
      at: 1_748_736_000,
      ct: 1_748_736_000,
      merge: false,
      subj: 'deep tree',
      files: Int32Array.from([0, 65, 1, 65]),
      fix: false,
      fire: false,
    }],
    tree: [
      { path: deepPath, oid: '1'.repeat(40), mode: '100644' },
      { path: 'index.js', oid: '2'.repeat(40), mode: '100644' },
    ],
    treeSet: new Set(paths),
    builtAt: Date.now(),
    ids: {
      raw: { idOf: Int32Array.from([0]), names: ['Ada'], bot: [false], mode: 'raw' },
      merged: { idOf: Int32Array.from([0]), names: ['Ada'], bot: [false], aliases: [[]], mode: 'merged' },
    },
  }
  const now = 1_750_000_000
  const view = mapView(model, { now })
  assert.equal(view.totals.files, 2)
  assert.equal(view.blocks.length > 0, true)
  const report = buildReport(model, { now })
  assert.equal(report.vitals.files, 2)
})

test('fileDetail and personDetail clamp and cap monthly buckets to MAX_MONTH_BUCKETS', () => {
  const path = 'src/hot.js'
  const commits = []
  // Generate 1,200 commits across distinct years from 1950 through 3149, plus year 9999.
  for (let i = 0; i < 1200; i++) {
    const year = 1950 + i
    const month = (i % 12) + 1
    const ad = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-15`
    commits.push({
      sha: String(i).padStart(40, '0'),
      a: 0,
      ad,
      at: 1_748_736_000,
      ct: 1_748_736_000,
      merge: false,
      subj: `change ${i}`,
      files: Int32Array.from([0, 77]),
      fix: false,
      fire: false,
    })
  }
  commits.push({
    sha: 'f'.repeat(40),
    a: 0,
    ad: '9999-12-31',
    at: 253_402_214_400,
    ct: 253_402_214_400,
    merge: false,
    subj: 'future',
    files: Int32Array.from([0, 77]),
    fix: false,
    fire: false,
  })
  const model = {
    head: 'f'.repeat(40),
    branch: 'main',
    branches: 1,
    authors: [{ name: 'Ada', email: 'ada@example.test' }],
    paths: [path],
    pathCount: Int32Array.from([commits.length]),
    pathIdx: new Map([[path, 0]]),
    commits,
    tree: [{ path, oid: '1'.repeat(40), mode: '100644' }],
    treeSet: new Set([path]),
    builtAt: Date.now(),
    ids: {
      raw: { idOf: Int32Array.from([0]), names: ['Ada'], bot: [false], mode: 'raw' },
      merged: { idOf: Int32Array.from([0]), names: ['Ada'], bot: [false], aliases: [[]], mode: 'merged' },
    },
  }
  const now = 1_797_724_800 // 2026-12-20
  const expectedMaxMonth = ymLabel(ym(maxTs(now)))

  const file = fileDetail(model, path, { now })
  assert.equal(file.months.length > 0 && file.months.length <= MAX_MONTH_BUCKETS, true, `file months=${file.months.length}`)
  assert.equal(file.months[file.months.length - 1][0], expectedMaxMonth)
  assert.equal(file.months.some(([m]) => m.startsWith('9999') || m.startsWith('1950')), false)

  const person = personDetail(model, 'Ada', { now })
  assert.equal(person.months.length > 0 && person.months.length <= MAX_MONTH_BUCKETS, true, `person months=${person.months.length}`)
  assert.equal(person.months[person.months.length - 1][0], expectedMaxMonth)
  assert.equal(person.months.some(([m]) => m.startsWith('9999') || m.startsWith('1950')), false)
})

test('parseGitConfigIncludes handles include/includeIf syntax variants and fails closed on malformed config', () => {
  const cfg = '\uFEFF' + [
    '# top comment',
    '[core]',
    '\tpath = /ignored/outside',
    '[include]',
    '\tpath = /outside/one',
    '\tPATH = "/outside/two with space" ; trailing comment',
    '[INCLUDE] path = /outside/inline',
    '[includeIf "gitdir:/work/"]',
    '\tpath = /outside/\\\ncontinued',
    '[includeIf.onbranch:main]',
    '\tpath = ~/secret.gitconfig',
    '[user]',
    '\tname = Ada',
  ].join('\n')
  assert.deepEqual(parseGitConfigIncludes(cfg), [
    '/outside/one',
    '/outside/two with space',
    '/outside/inline',
    '/outside/continued',
    '~/secret.gitconfig',
  ])
  // Windows CRLF line endings parse cleanly.
  assert.deepEqual(parseGitConfigIncludes('[include]\r\n\tpath = /crlf/one\r\n[core]\r\n\tbare = false\r\n'), ['/crlf/one'])
  // Malformed syntax, bare CR (`\r` not followed by `\n`), and control chars must fail closed (null).
  assert.equal(parseGitConfigIncludes('[include]\n\tpath = "unclosed\n'), null)
  assert.equal(parseGitConfigIncludes('[include]\n\tpath\n'), null)
  assert.equal(parseGitConfigIncludes('[include\n\tpath = /outside/x\n'), null)
  assert.equal(parseGitConfigIncludes('[includeIf\r"gitdir:/"]\n\tpath = /outside/x\n'), null)
  assert.equal(parseGitConfigIncludes('[includeIf\r "gitdir:/"]\n\tpath = /outside/x\n'), null)
  assert.equal(parseGitConfigIncludes('[include\r]\n\tpath = /outside/x\n'), null)
  assert.equal(parseGitConfigIncludes('[includeIf\v"gitdir:/"]\n\tpath = /outside/x\n'), null)
  assert.equal(parseGitConfigIncludes('[include]\n\tpath\r= /outside/x\n'), null)
  assert.equal(parseGitConfigIncludes('[include]\rpath = /outside/x\n'), null)
})

test('isSingleMemberPrivateGroup enforces OpenSSH/pam_umask UPG rules and fails closed on shared/remote groups', () => {
  const basePasswd = [
    'root:x:0:0:root:/root:/bin/bash',
    'nobody:*:-2:-2:Unprivileged User:/var/empty:/usr/bin/false',
    'alice:x:1000:1000:Alice:/home/alice:/bin/bash',
    'bob:x:1001:1001:Bob:/home/bob:/bin/bash',
  ].join('\n')
  const baseGroup = [
    'root:x:0:',
    'staff:x:20:alice,bob',
    'alice:x:1000:',
    'bob:x:1001:',
  ].join('\n')
  const localNss = [
    '# Standard Ubuntu/Debian local NSS config',
    'passwd:         files systemd',
    'group:          files [SUCCESS=merge] systemd',
  ].join('\n')

  // Valid single-member UPG (empty member list, explicit self member, or no nsswitch).
  assert.equal(isSingleMemberPrivateGroup({ username: 'alice', uid: 1000, gid: 1000, etcGroup: baseGroup, etcPasswd: basePasswd, nsswitch: localNss }), true)
  assert.equal(isSingleMemberPrivateGroup({ username: 'alice', uid: 1000, gid: 1000, etcGroup: 'alice:x:1000:alice\n', etcPasswd: basePasswd, nsswitch: localNss }), true)
  assert.equal(isSingleMemberPrivateGroup({ username: 'alice', uid: 1000, gid: 1000, etcGroup: baseGroup, etcPasswd: basePasswd }), true)

  // Shared group: macOS staff (group name != username).
  assert.equal(isSingleMemberPrivateGroup({ username: 'alice', uid: 1000, gid: 20, etcGroup: baseGroup, etcPasswd: 'alice:x:1000:20:Alice:/Users/alice:/bin/zsh\n' }), false)

  // Shared group: supplementary member in /etc/group (single or duplicate GID line).
  assert.equal(isSingleMemberPrivateGroup({ username: 'alice', uid: 1000, gid: 1000, etcGroup: 'alice:x:1000:bob\n', etcPasswd: basePasswd, nsswitch: localNss }), false)
  assert.equal(isSingleMemberPrivateGroup({ username: 'alice', uid: 1000, gid: 1000, etcGroup: 'alice:x:1000:alice,bob\n', etcPasswd: basePasswd, nsswitch: localNss }), false)
  assert.equal(isSingleMemberPrivateGroup({ username: 'alice', uid: 1000, gid: 1000, etcGroup: 'alice:x:1000:\nalice:x:1000:bob\n', etcPasswd: basePasswd, nsswitch: localNss }), false)

  // Shared group: another user in /etc/passwd shares primary gid 1000.
  const sharedPrimaryPasswd = `${basePasswd}\ncharlie:x:1002:1000:Charlie:/home/charlie:/bin/bash\n`
  assert.equal(isSingleMemberPrivateGroup({ username: 'alice', uid: 1000, gid: 1000, etcGroup: baseGroup, etcPasswd: sharedPrimaryPasswd, nsswitch: localNss }), false)

  // Remote or non-local NSS directory sources must fail closed.
  for (const badNss of [
    'passwd: files sss\ngroup: files sss\n',
    'passwd: files ldap\ngroup: files\n',
    'passwd: files\ngroup: files nis\n',
    'passwd: compat\ngroup: compat\n',
    'passwd: files [unclosed\ngroup: files\n',
    'passwd: files\n', // missing group: line
  ]) {
    assert.equal(isSingleMemberPrivateGroup({ username: 'alice', uid: 1000, gid: 1000, etcGroup: baseGroup, etcPasswd: basePasswd, nsswitch: badNss }), false, badNss)
  }

  // NIS compat lines or malformed inputs fail closed.
  assert.equal(isSingleMemberPrivateGroup({ username: 'alice', uid: 1000, gid: 1000, etcGroup: `${baseGroup}\n+:::\n`, etcPasswd: basePasswd }), false)
  assert.equal(isSingleMemberPrivateGroup({ username: '', uid: 1000, gid: 1000, etcGroup: baseGroup, etcPasswd: basePasswd }), false)
  assert.equal(isSingleMemberPrivateGroup({ username: 'alice', uid: 1000, gid: 1000, etcGroup: '', etcPasswd: basePasswd }), false)
})
