import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { parse } from 'yaml'
import { createWinProcessTimeProbe as hostCreateWinProcessTimeProbe, processStartDefault as hostProcessStart, procStatStart as hostProcStatStart, psLstart as hostPsLstart, WIN_NATIVE_UNAVAILABLE as HOST_WIN_NATIVE_UNAVAILABLE } from '../../ds-bot/src/host/home-lock.js'
import { disk } from '../src/copy-tree.mjs'
import { copySessions, createWinProcessTimeProbe, findTeam, importTeam, processStartDefault, procStatStart, psLstart, recoverImportJournals, restoreSessions, sessionDirs, sessionIdsOf, teamInUse, teamSizes, userDshHome, WIN_NATIVE_UNAVAILABLE } from '../src/import.mjs'

const write = (path, text) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
// The import's stage folders in a data location.
const staged = to => readdirSync(to).filter(name => /^\.import-\d+$/u.test(name))

function oldSessionDirs(from, ids) {
  const root = join(from, 'sessions')
  const groups = existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []
  const found = []
  const missing = []
  for (const id of ids) {
    const group = groups.find(name => existsSync(join(root, name, id)))
    if (group === undefined) missing.push(id)
    else found.push({ id, group })
  }
  return { found, missing }
}

describe('sessionDirs', () => {
  let root
  before(() => { root = mkdtempSync(join(tmpdir(), 'ds-bot-session-index-')) })
  after(() => { rmSync(root, { recursive: true, force: true }) })

  test('skips impossible probes in a large batch', async (t) => {
    const from = join(root, 'probes')
    for (let i = 0; i < 64; i++) mkdirSync(join(from, 'sessions', `g${i}`), { recursive: true })
    const ids = Array.from({ length: 1000 }, (_, i) => `s${i}`)
    for (const id of ids) mkdirSync(join(from, 'sessions', 'g63', id))
    let probes = 0
    t.mock.method(disk, 'existsSync', path => { probes++; return existsSync(path) })
    const { sessionDirs: discover } = await import('../src/import.mjs?session-probes')
    assert.deepEqual(discover(from, ids), oldSessionDirs(from, ids))
    if (process.platform !== 'win32') assert.ok(probes <= 1001, `${probes} probes`)
  })

  test('matches native lookup for duplicates, links, case, Unicode and unusual ids', () => {
    const from = join(root, 'equivalence')
    for (const group of ['a', 'b', 'c']) mkdirSync(join(from, 'sessions', group), { recursive: true })
    for (const [group, id] of [['a', 'shared'], ['b', 'shared'], ['b', 'Case'], ['c', 'é'], ['a', 'K']]) {
      mkdirSync(join(from, 'sessions', group, id))
    }
    symlinkSync(join(from, 'sessions', 'a', 'shared'), join(from, 'sessions', 'b', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    symlinkSync(join(from, 'absent'), join(from, 'sessions', 'a', 'broken'), process.platform === 'win32' ? 'junction' : 'dir')
    const ids = ['shared', 'missing', 'shared', 'linked', 'broken', 'case', 'é', 'é', 'k', '', '.', '..', 'b/shared', 'a\\shared', 'nul\0id']
    assert.deepEqual(sessionDirs(from, ids), oldSessionDirs(from, ids))
    assert.deepEqual(sessionDirs(from, Array.from({ length: 20 }, () => ids).flat()), oldSessionDirs(from, Array.from({ length: 20 }, () => ids).flat()))
    assert.deepEqual(sessionDirs(from, []), { found: [], missing: [] })
    assert.deepEqual(sessionDirs(join(root, 'absent'), ids), oldSessionDirs(join(root, 'absent'), ids))
  })

  test('probes groups whose listing fails', async (t) => {
    const from = join(root, 'unreadable')
    mkdirSync(join(from, 'sessions', 'group', 'present'), { recursive: true })
    t.mock.method(disk, 'readdirSync', (path, ...args) => {
      if (path === join(from, 'sessions', 'group')) throw new Error('unreadable')
      return readdirSync(path, ...args)
    })
    const { sessionDirs: discover } = await import('../src/import.mjs?session-unreadable')
    const ids = Array(512).fill('present').concat('missing')
    assert.deepEqual(discover(from, ids), oldSessionDirs(from, ids))
  })

  test('keeps the full probe for small batches without listing groups', async (t) => {
    const from = join(root, 'small')
    const sessions = join(from, 'sessions')
    for (let i = 0; i < 64; i++) mkdirSync(join(from, 'sessions', `g${i}`), { recursive: true })
    const listings = []
    t.mock.method(disk, 'readdirSync', (path, ...args) => {
      listings.push(path)
      return readdirSync(path, ...args)
    })
    const { sessionDirs: discover } = await import('../src/import.mjs?session-small')
    const ids = Array(8).fill('missing')
    assert.deepEqual(discover(from, ids), { found: [], missing: ids })
    assert.deepEqual(listings, [sessions])
  })

  test('does not list later groups when the first group finds every Session', async (t) => {
    const from = join(root, 'first-group')
    const sessions = join(from, 'sessions')
    for (let i = 0; i < 16; i++) mkdirSync(join(sessions, `g${i}`), { recursive: true })
    const first = join(sessions, readdirSync(sessions)[0])
    const ids = Array.from({ length: 64 }, (_, i) => `s${i}`)
    for (const id of ids) mkdirSync(join(first, id))
    const listings = []
    t.mock.method(disk, 'readdirSync', (path, ...args) => {
      listings.push(path)
      return readdirSync(path, ...args)
    })
    const { sessionDirs: discover } = await import('../src/import.mjs?session-first')
    const threshold = ids.slice(0, 32)
    assert.deepEqual(discover(from, threshold), oldSessionDirs(from, threshold))
    assert.deepEqual(listings, [sessions])
    listings.length = 0
    assert.deepEqual(discover(from, ids), oldSessionDirs(from, ids))
    assert.deepEqual(listings, process.platform === 'win32' ? [sessions] : [sessions, first])
  })

  test('matches the frozen discovery on deterministic randomized trees', () => {
    let seed = 1950
    const random = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n }
    for (let round = 0; round < 8; round++) {
      const from = join(root, `random-${round}`)
      for (let g = 0; g < 16; g++) {
        const group = join(from, 'sessions', `g${g}`)
        mkdirSync(group, { recursive: true })
        for (let i = 0; i < 30; i++) mkdirSync(join(group, `s${random(100)}`), { recursive: true })
      }
      const ids = Array.from({ length: 200 }, () => `s${random(130)}`)
      assert.deepEqual(sessionDirs(from, ids), oldSessionDirs(from, ids))
    }
  })
})

describe('Session copies', () => {
  function fixture(t, ids) {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-session-copy-'))
    const from = join(root, 'old')
    const to = join(root, 'new')
    const sources = ids.map(id => join(from, 'sessions', 'group', id))
    const team = { bots: { bot: { id: ids[0], segments: ids.slice(1).map(sessionId => ({ sessionId })) } } }
    for (const source of sources) mkdirSync(source, { recursive: true })
    write(join(from, 'bot', 'state.json'), JSON.stringify(team))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    return { from, to, sources, team }
  }

  test('copies four Sessions at a time and counts each completion', async (t) => {
    const ids = Array.from({ length: 8 }, (_, i) => `session-${i}`)
    const { from, to, sources, team } = fixture(t, ids)
    const first = Promise.withResolvers()
    const completed = []
    const progress = []
    let active = 0
    let peak = 0
    t.mock.method(fsp, 'cp', async (source, target) => {
      peak = Math.max(peak, ++active)
      if (source === sources[0]) await first.promise
      else await nextTurn()
      completed.push([source, target])
      active--
    })
    syncBuiltinESMExports()
    const { copySessions: copy } = await import('../src/import.mjs?session-pool')
    const pending = copy(from, team, to, undefined, (done, total) => progress.push([done, total, completed.length]))
    await nextTurn()
    first.resolve()
    assert.deepEqual(await pending, ids)
    assert.equal(peak, 4)
    assert.notEqual(completed[0]?.[0], sources[0])
    assert.deepEqual(completed.toSorted(), sources.map((source, i) => [source, join(to, 'sessions', 'group', ids[i])]))
    assert.deepEqual(progress, ids.map((_, i) => [i + 1, ids.length, i + 1]))
  })

  test('keeps overlapping Session paths in source order', async (t) => {
    const ids = ['one', 'one/two']
    const { from, to, sources, team } = fixture(t, ids)
    const events = []
    t.mock.method(fsp, 'cp', async (source, target) => {
      events.push(['start', source, target])
      await nextTurn()
      events.push(['finish', source, target])
    })
    syncBuiltinESMExports()
    const { copySessions: copy } = await import('../src/import.mjs?session-overlap')
    assert.deepEqual(await copy(from, team, to), ids)
    assert.deepEqual(events, ids.flatMap((id, i) => ['start', 'finish'].map(event =>
      [event, sources[i], join(to, 'sessions', 'group', id)])))
  })

  test('stops reporting progress and rejects when every Session was dispatched before cancellation', async (t) => {
    const { from, to, sources, team } = fixture(t, ['one', 'two', 'three', 'four'])
    const controller = new AbortController()
    const finishOthers = Promise.withResolvers()
    const dispatched = []
    const completed = []
    const progress = []
    t.mock.method(fsp, 'cp', async (source) => {
      dispatched.push(source)
      if (source !== sources[0]) await finishOthers.promise
      completed.push(source)
    })
    syncBuiltinESMExports()
    const { copySessions: copy } = await import('../src/import.mjs?session-all-dispatched')
    const pending = copy(from, team, to, controller.signal, (done, total) => {
      progress.push([done, total])
      controller.abort()
    })
    const settled = pending.then(() => ({ completed: [...completed] }), error => ({ completed: [...completed], error }))
    await nextTurn()
    finishOthers.resolve()
    const result = await settled
    assert.deepEqual(dispatched, sources)
    assert.deepEqual(result.completed, sources)
    assert.deepEqual(progress, [[1, 4]])
    assert.equal(result.error, controller.signal.reason)
  })

  for (const outcome of ['abort', 'error']) {
    test(`drains Session copies before cleaning the stage after an ${outcome}`, async (t) => {
      const { from, to, sources } = fixture(t, ['one', 'two', 'three', 'four', 'five'])
      const controller = new AbortController()
      const reason = Object.assign(new Error(outcome), { code: 'EACCES' })
      const started = Promise.withResolvers()
      const stopFirst = Promise.withResolvers()
      const finishOthers = Promise.withResolvers()
      const { cp, rm } = fsp
      const dispatched = []
      const active = new Set()
      const pendingAtCleanup = []
      const bytesAfterAbort = []
      let stage
      t.mock.method(fsp, 'cp', async (source, target, options) => {
        if (source === join(from, 'bot')) {
          stage = dirname(target)
          return cp(source, target, options)
        }
        dispatched.push(source)
        active.add(source)
        try {
          if (source === sources[0]) {
            started.resolve()
            await stopFirst.promise
          } else {
            await finishOthers.promise
            const file = join(source, 'data')
            writeFileSync(file, 'data')
            await options.filter(file)
          }
        } finally {
          active.delete(source)
        }
      })
      t.mock.method(fsp, 'rm', (path, ...args) => {
        if (path === stage) pendingAtCleanup.push([...active])
        return rm(path, ...args)
      })
      syncBuiltinESMExports()
      const { importTeam: copy } = await import(`../src/import.mjs?session-drain-${outcome}`)
      const pending = assert.rejects(copy({
        from, to, workspace: join(to, 'workspace'), signal: controller.signal,
        onProgress: (bytes) => { if (controller.signal.aborted) bytesAfterAbort.push(bytes) },
      }), error => error === reason)
      await started.promise
      if (outcome === 'abort') controller.abort(reason)
      if (outcome === 'error') stopFirst.reject(reason)
      else stopFirst.resolve()
      await nextTurn()
      finishOthers.resolve()
      await pending
      assert.deepEqual(dispatched, sources.slice(0, 4))
      assert.deepEqual(pendingAtCleanup, [[]])
      assert.deepEqual(bytesAfterAbort, [])
      assert.deepEqual(staged(to), [])
      assert.equal(existsSync(join(to, 'bot')), false)
    })
  }
})

function treeHash(dir) {
  const hash = createHash('sha256')
  const walk = (at) => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name)
      if (statSync(path).isDirectory()) walk(path)
      else hash.update(relative(dir, path)).update(readFileSync(path))
    }
  }
  walk(dir)
  return hash.digest('hex')
}

// A user's DSH home: Chief in two parts, Writer, a group where Chief is in two parts and
// which has its own Session, the team's own files, two profiles and one that DSH cannot read.
const TEAM = {
  version: 1,
  workspaceId: 'w-old',
  mainBotIds: ['session-a'],
  bots: {
    'session-a': { id: 'session-a', name: 'Chief', sessionId: 'session-a2', segments: [{ sessionId: 'session-a' }] },
    'session-b': { id: 'session-b', name: 'Writer', workDir: '/projects/site' },
  },
  rooms: {
    'session-r1': {
      id: 'session-r1', name: 'Ops', members: ['session-a', 'session-b'],
      sessions: { 'session-a': 'session-g', 'session-b': 'session-gone' },
      segments: { 'session-a': [{ sessionId: 'session-g0', endedAt: 1 }] },
    },
  },
  agents: { x: { id: 'x' } },
}
const TEAM_SESSIONS = [['--team--', 'session-a'], ['--team--', 'session-a2'], ['--team--', 'session-g'], ['--team--', 'session-g0'], ['--team--', 'session-r1'], ['--site--', 'session-b']]

// Frozen serial size calculation from e9a907e8, before the parallel walk.
async function serialTeamSizes(from, team, { budget = 2000, now = Date.now } = {}) {
  const { lstat, readdir } = disk.promises
  const regenerable = new Set(['node_modules', '.venv', '__pycache__', '.pnpm-store', '.next'])
  const leftBehind = new Set(['state.lock', 'inflight.json', 'workspace'])
  const over = Symbol('over budget')
  const clock = { until: now() + budget, now }
  const measure = async (path, tally, regen = false) => {
    if (clock.now() > clock.until) throw over
    const entry = await lstat(path).catch(() => undefined)
    if (entry === undefined) return
    if (!entry.isDirectory()) {
      tally.bytes += entry.size
      if (regen) tally.regen += entry.size
      return
    }
    for (const name of await readdir(path).catch(() => [])) await measure(join(path, name), tally, regen || regenerable.has(name))
  }
  const sessions = join(from, 'sessions')
  const groups = existsSync(sessions) ? readdirSync(sessions, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []
  const found = sessionIdsOf(team).flatMap(id => {
    const group = groups.find(name => existsSync(join(sessions, name, id)))
    return group === undefined ? [] : [{ id, group }]
  })
  if (clock.now() > clock.until) return { sessions: found.length }
  const chats = { bytes: 0, regen: 0 }
  const work = { bytes: 0, regen: 0 }
  const bot = join(from, 'bot')
  try {
    for (const name of await readdir(bot).catch(() => [])) {
      if (!leftBehind.has(name)) await measure(join(bot, name), chats)
    }
    for (const { id, group } of found) await measure(join(sessions, group, id), chats)
    await measure(join(from, 'attachments'), chats)
    await measure(join(bot, 'workspace'), work)
  } catch (error) {
    if (error === over) return { sessions: found.length }
    throw error
  }
  return { sessions: found.length, chats: chats.bytes, work: work.bytes, regen: work.regen }
}

describe('teamSizes', () => {
  let root
  before(() => { root = mkdtempSync(join(tmpdir(), 'ds-bot-app-sizes-')) })
  after(() => { rmSync(root, { recursive: true, force: true }) })

  test('counts discovery against the budget and omits sizes when it expires', async () => {
    let time = 0
    const team = { bots: { bot: { id: 'bot', get segments() { time += 2; return [] } } } }
    mkdirSync(join(root, 'sessions', 'group', 'bot'), { recursive: true })
    assert.deepEqual(await teamSizes(root, team, { budget: 1, now: () => time }), { sessions: 1 })
  })

  test('measures a discovered Session within the budget', async () => {
    write(join(root, 'sessions', 'group', 'sized', 'chat.txt'), 'chat')
    assert.deepEqual(await teamSizes(root, { bots: { sized: { id: 'sized' } } }, { now: () => 0 }), {
      sessions: 1, chats: 4, work: 0, regen: 0,
    })
  })

  test('measures an empty team', async () => {
    assert.deepEqual(await teamSizes(root, {}, { now: () => 0 }), { sessions: 0, chats: 0, work: 0, regen: 0 })
  })

  test('matches the serial walk for nested files, links, unreadable entries and absent roots', async (t) => {
    const from = join(root, 'equivalent')
    oldHome(from)
    const home = join(from, 'dsh')
    const workspace = join(home, 'bot', 'workspace')
    write(join(workspace, 'node_modules', 'pkg', 'lib', 'index.js'), 'regenerable')
    write(join(workspace, 'src', 'nested', 'index.js'), 'source')
    const denied = join(workspace, 'unreadable')
    write(denied, 'not counted')
    const deniedDir = join(workspace, 'unreadable-dir')
    write(join(deniedDir, 'hidden'), 'not counted either')
    mkdirSync(join(workspace, 'empty'))
    symlinkSync(join(workspace, 'missing'), join(workspace, 'broken'), 'file')
    symlinkSync(workspace, join(workspace, 'self'), process.platform === 'win32' ? 'junction' : 'dir')
    const original = disk.promises.lstat
    t.mock.method(disk.promises, 'lstat', async path => {
      if (path === denied) throw Object.assign(new Error('unreadable'), { code: 'EACCES' })
      return original(path)
    })
    const originalReaddir = disk.promises.readdir
    t.mock.method(disk.promises, 'readdir', async (...args) => {
      if (args[0] === deniedDir) throw Object.assign(new Error('unreadable'), { code: 'EACCES' })
      return originalReaddir(...args)
    })
    const { teamSizes: sizes } = await import('../src/import.mjs?size-equivalence')
    for (const [at, team] of [[home, TEAM], [join(workspace, 'empty'), {}], [join(root, 'missing'), {}]]) {
      assert.deepEqual(await sizes(at, team, { now: () => 0 }), await serialTeamSizes(at, team, { now: () => 0 }))
    }
    assert.deepEqual(await Promise.all([sizes(home, TEAM, { now: () => 0 }), sizes(home, TEAM, { now: () => 0 })]),
      [await serialTeamSizes(home, TEAM, { now: () => 0 }), await serialTeamSizes(home, TEAM, { now: () => 0 })])
  })

  test('drains in-flight stats on budget expiry without starting more operations', async (t) => {
    const from = join(root, 'drain')
    const workspace = join(from, 'bot', 'workspace')
    for (let i = 0; i < 40; i++) write(join(workspace, `file-${i}`), 'x')
    const original = disk.promises.lstat
    let time = 0
    let started = 0
    let settled = 0
    const releases = []
    let ready
    const inFlight = new Promise(resolve => { ready = resolve })
    t.mock.method(disk.promises, 'lstat', async path => {
      if (dirname(path) !== workspace) return original(path)
      started++
      if (started === 2) time = 2
      return new Promise((resolve, reject) => {
        releases.push(() => {
          settled++
          if (settled === 2) reject(new Error('unreadable'))
          else resolve({ isDirectory: () => false, size: 1 })
        })
        if (started === 2) ready()
      })
    })
    const { teamSizes: sizes } = await import('../src/import.mjs?size-drain')
    let resolved = false
    const result = sizes(from, {}, { budget: 1, now: () => time }).then(value => { resolved = true; return value })
    await inFlight
    try {
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(resolved, false, 'must wait for in-flight stats after another task expires')
      assert.equal(started, 2)
      releases[0]()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(resolved, false, 'must drain every sibling, not just the first')
    } finally {
      for (const release of releases.slice(settled)) release()
      await result
    }
    assert.equal(settled, 2)
    assert.equal(started, 2)
    assert.deepEqual(await result, { sessions: 0 })
  })
})

function oldHome(root) {
  const from = join(root, 'dsh')
  write(join(from, 'bot', 'state.json'), JSON.stringify(TEAM))
  write(join(from, 'bot', 'state.lock'), '{}')
  write(join(from, 'bot', 'inflight.json'), '{}')
  write(join(from, 'bot', 'memory', 'session-a.md'), 'remember')
  write(join(from, 'bot', 'workspace', 'notes.txt'), 'old notes')
  write(join(from, 'bot', 'workspace', 'kept.txt'), 'old kept')
  for (const [group, id] of TEAM_SESSIONS) write(join(from, 'sessions', group, id, 'session.v4.jsonl.zstd'), id)
  write(join(from, 'sessions', '--team--', 'session-other', 'session.v4.jsonl.zstd'), 'not the team')
  write(join(from, 'attachments', 'ab', 'cdef'), 'file')
  write(join(from, '.credentials.yaml'), 'DEEPSEEK_API_KEY: fake\n')
  write(join(from, '.env'), 'X=1\n')
  write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), [
    '- id: llm-pi-ai', '  config:', '    providers:', '      moonshotai:', '        apiKeyEnv: MOONSHOTAI_API_KEY',
    '- id: agent-default-model', '  config:', '    model: deepseek-official/deepseek-flash',
    '- id: some-plugin', '  name: some-plugin', '',
  ].join('\n'))
  write(join(from, 'profiles', 'web', 'cordis.patch.yml'), '- id: some-plugin\n  name: some-plugin\n')
  write(join(from, 'profiles', 'broken', 'cordis.patch.yml'), '- id: llm-deepseek\n  config: [unclosed\n')
  return from
}

// What the Host's first start writes to the data location's .credentials.yaml: the connection
// plugin's browser session grant, and nothing else.
const HOST_CREDENTIALS = [
  'version: 1', 'records:', '  client-connection/browser-session:', '    kind: grant', '    payload:',
  '      version: 1', `      secret: ${'A'.repeat(43)}`, '',
].join('\n')

// The app's data location after the Host's first start, and the folder chosen for the Bots' files.
function newHome(root) {
  const to = join(root, 'ds-bot')
  write(join(to, 'bot', 'state.json'), JSON.stringify({ version: 1, mainBotIds: [], bots: {}, rooms: {} }))
  write(join(to, '.credentials.yaml'), HOST_CREDENTIALS)
  write(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), '- id: llm-pi-ai\n  config:\n    providers: {}\n- id: webserver\n  config:\n    port: 0\n- id: ui-settings-general\n  config:\n    welcomeNoticeVersion: seen\n')
  const workspace = join(root, 'DS Bot')
  write(join(workspace, 'kept.txt'), 'new kept')
  return { to, workspace }
}

describe('importTeam', () => {
  let root, from, to, workspace, oldTree, summary
  before(async () => {
    root = mkdtempSync(join(tmpdir(), 'ds-bot-app-import-'))
    from = oldHome(root);
    ({ to, workspace } = newHome(root))
    oldTree = treeHash(from)
    summary = await importTeam({ from, to, workspace, profile: 'desktop', dsh: '0.2.0-rc.2' })
  })
  after(() => { rmSync(root, { recursive: true, force: true }) })

  test('copies the team without its lock, its turns in flight, its workspace, its old workspace id or Agents', () => {
    const team = readJson(join(to, 'bot', 'state.json'))
    assert.deepEqual(Object.keys(team.bots), ['session-a', 'session-b'])
    assert.equal(team.workspaceId, undefined)
    assert.deepEqual(team.agents, {})
    assert.equal(readFileSync(join(to, 'bot', 'memory', 'session-a.md'), 'utf8'), 'remember')
    for (const name of ['state.lock', 'inflight.json', 'workspace']) assert.equal(existsSync(join(to, 'bot', name)), false, name)
  })

  test('copies every Session the team names into the same folder group, and only those', () => {
    for (const [group, id] of TEAM_SESSIONS) assert.equal(readFileSync(join(to, 'sessions', group, id, 'session.v4.jsonl.zstd'), 'utf8'), id)
    assert.equal(existsSync(join(to, 'sessions', '--team--', 'session-other')), false)
    assert.deepEqual(summary.missingSessions, ['session-gone'])
    assert.equal(summary.sessions, 6)
  })

  test('copies the own Session of every group, so an imported group can be opened', () => {
    assert.equal(readFileSync(join(to, 'sessions', '--team--', 'session-r1', 'session.v4.jsonl.zstd'), 'utf8'), 'session-r1')
  })

  test('copies the attachments, the keys, and the model rows of the chosen profile', () => {
    assert.equal(readFileSync(join(to, 'attachments', 'ab', 'cdef'), 'utf8'), 'file')
    assert.equal(readFileSync(join(to, '.credentials.yaml'), 'utf8'), 'DEEPSEEK_API_KEY: fake\n')
    assert.equal(readFileSync(join(to, '.env'), 'utf8'), 'X=1\n')
    const patch = parse(readFileSync(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8'))
    // The data location's other rows stay, such as the Settings page's own.
    assert.deepEqual(patch.map(row => row.id), ['webserver', 'ui-settings-general', 'llm-pi-ai', 'agent-default-model'])
    assert.deepEqual(patch[1].config, { welcomeNoticeVersion: 'seen' })
    assert.deepEqual(patch[2].config.providers, { moonshotai: { apiKeyEnv: 'MOONSHOTAI_API_KEY' } })
  })

  test('puts the old workspace files in the chosen folder without replacing one that is there', () => {
    assert.equal(readFileSync(join(workspace, 'notes.txt'), 'utf8'), 'old notes')
    assert.equal(readFileSync(join(workspace, 'kept.txt'), 'utf8'), 'new kept')
  })

  test('records the import, leaves nothing staged and changes nothing in the old home', () => {
    const record = readJson(join(to, 'bot', 'imported.json'))
    assert.deepEqual({ ...record, at: undefined }, {
      from, at: undefined, dsh: '0.2.0-rc.2', bots: 2, rooms: 1, sessions: 6, missingSessions: ['session-gone'],
      keys: ['.credentials.yaml', '.env'], keptKeys: [], modelSettings: 'desktop',
    })
    assert.deepEqual(readdirSync(to).filter(name => name.startsWith('.import-')), [])
    assert.equal(treeHash(from), oldTree)
  })

  test('does not replace a team that is there', async () => {
    await assert.rejects(importTeam({ from, to, workspace }), /already has a Bot team/u)
  })

  test('strips profile-bound DSH bundle plugin state while preserving built-in and MCP plugin settings', async () => {
    const pluginRoot = mkdtempSync(join(tmpdir(), 'ds-bot-app-import-plugins-'))
    try {
      const src = oldHome(join(pluginRoot, 'dsh-bundle'))
      const teamWithDsh = {
        ...TEAM,
        plugins: {
          slots: { browser: 'dsh:dsh-ego-browser', custom: 'mcp:custom-slot' },
          slotPackages: { browser: { id: 'dsh:dsh-ego-browser', packageName: 'dsh-ego-browser' } },
          enabled: { 'mcp:notes': true, 'dsh:ds-headbot': true },
          offFor: { 'mcp:notes': ['session-b'] },
          custom: {
            'mcp:notes': { id: 'mcp:notes', kind: 'mcp', name: 'Notes' },
            'dsh:custom-pkg': { id: 'dsh:custom-pkg', kind: 'dsh', name: 'Custom Pkg' },
          },
          snapshots: {
            'dsh:dsh-ego-browser': { id: 'dsh:dsh-ego-browser', kind: 'dsh', slot: 'browser' },
            'mcp:notes': { id: 'mcp:notes', kind: 'mcp', name: 'Notes' },
          },
          sources: [{ id: 'src-1', url: 'https://example.com/registry.json' }],
          knownPrefixes: { 'dsh-ego-browser': ['ego_'] },
          knownTools: { 'dsh-ego-browser': ['ego_open'] },
          bundleTools: { 'dsh-ego-browser': ['ego_open'] },
          consent: {
            'dsh:dsh-ego-browser': { fingerprint: 'dsh-fp' },
            'mcp:notes': { fingerprint: 'mcp-fp' },
          },
          managedBundles: { 'dsh-ego-browser': true },
          customRegistries: { 'dsh-ego-browser': true },
          trustedOfficialBundles: { 'dsh-ego-browser': { version: '1.0.0' } },
        },
      }
      write(join(src, 'bot', 'state.json'), JSON.stringify(teamWithDsh))
      const dest1 = newHome(join(pluginRoot, 'dsh-bundle'))
      await importTeam({ from: src, to: dest1.to, workspace: dest1.workspace })
      const imported1 = readJson(join(dest1.to, 'bot', 'state.json'))
      assert.deepEqual(imported1.plugins.slots, { custom: 'mcp:custom-slot' })
      assert.deepEqual(imported1.plugins.slotPackages, {})
      assert.deepEqual(imported1.plugins.enabled, { 'mcp:notes': true })
      assert.deepEqual(imported1.plugins.offFor, { 'mcp:notes': ['session-b'] })
      assert.deepEqual(Object.keys(imported1.plugins.custom), ['mcp:notes', 'dsh:custom-pkg'])
      assert.deepEqual(Object.keys(imported1.plugins.snapshots), ['mcp:notes'])
      assert.deepEqual(imported1.plugins.sources, [{ id: 'src-1', url: 'https://example.com/registry.json' }])
      assert.deepEqual(imported1.plugins.consent, { 'mcp:notes': { fingerprint: 'mcp-fp' } })
      assert.deepEqual(imported1.plugins.managedBundles, {})
      assert.deepEqual(imported1.plugins.customRegistries, {})
      assert.deepEqual(imported1.plugins.trustedOfficialBundles, {})
      assert.deepEqual(imported1.plugins.knownPrefixes, {})
      assert.deepEqual(imported1.plugins.knownTools, {})
      assert.deepEqual(imported1.plugins.bundleTools, {})

      // Explicit `builtin:readonly` browser choice is preserved (never silently escalated).
      const srcRo = oldHome(join(pluginRoot, 'readonly'))
      write(join(srcRo, 'bot', 'state.json'), JSON.stringify({
        ...TEAM,
        plugins: { slots: { browser: 'builtin:readonly' } },
      }))
      const dest2 = newHome(join(pluginRoot, 'readonly'))
      await importTeam({ from: srcRo, to: dest2.to, workspace: dest2.workspace })
      assert.equal(readJson(join(dest2.to, 'bot', 'state.json')).plugins.slots.browser, 'builtin:readonly')

      // Legacy `state.browser.active` pointing to an uninstalled DSH bundle is cleared even when
      // `state.plugins` is absent, so `store.js` migration cannot resurrect it on first launch.
      const srcLegacyBundle = oldHome(join(pluginRoot, 'legacy-bundle'))
      write(join(srcLegacyBundle, 'bot', 'state.json'), JSON.stringify({
        ...TEAM,
        browser: { active: 'dsh:dsh-ego-browser', keepMe: true },
      }))
      const dest3 = newHome(join(pluginRoot, 'legacy-bundle'))
      await importTeam({ from: srcLegacyBundle, to: dest3.to, workspace: dest3.workspace })
      const imported3 = readJson(join(dest3.to, 'bot', 'state.json'))
      assert.equal(imported3.browser.active, undefined)
      assert.equal(imported3.browser.keepMe, true)

      // Stale legacy `browser.active: 'readonly'` alongside a stripped `plugins.slots.browser`
      // is cleared so it cannot silently downgrade an interactive browser user to read-only.
      const srcStaleRo = oldHome(join(pluginRoot, 'stale-legacy-ro'))
      write(join(srcStaleRo, 'bot', 'state.json'), JSON.stringify({
        ...TEAM,
        browser: { active: 'readonly' },
        plugins: { slots: { browser: 'dsh:dsh-ego-browser' } },
      }))
      const dest4 = newHome(join(pluginRoot, 'stale-legacy-ro'))
      await importTeam({ from: srcStaleRo, to: dest4.to, workspace: dest4.workspace })
      const imported4 = readJson(join(dest4.to, 'bot', 'state.json'))
      assert.equal(imported4.plugins.slots.browser, undefined)
      assert.equal(imported4.browser.active, undefined)

      // Genuine legacy `browser.active: 'readonly'` with no `plugins.slots.browser` is preserved.
      const srcLegacyRo = oldHome(join(pluginRoot, 'legacy-ro'))
      write(join(srcLegacyRo, 'bot', 'state.json'), JSON.stringify({
        ...TEAM,
        browser: { active: 'readonly' },
      }))
      const dest5 = newHome(join(pluginRoot, 'legacy-ro'))
      await importTeam({ from: srcLegacyRo, to: dest5.to, workspace: dest5.workspace })
      assert.equal(readJson(join(dest5.to, 'bot', 'state.json')).browser.active, 'readonly')

      // Bare legacy `plugins.slots.browser` aliases are canonicalized to `builtin:*` IDs on import.
      const srcBareSlotRo = oldHome(join(pluginRoot, 'bare-slot-ro'))
      write(join(srcBareSlotRo, 'bot', 'state.json'), JSON.stringify({
        ...TEAM,
        browser: { active: 'readonly' },
        plugins: { slots: { browser: 'readonly' } },
      }))
      const dest6 = newHome(join(pluginRoot, 'bare-slot-ro'))
      await importTeam({ from: srcBareSlotRo, to: dest6.to, workspace: dest6.workspace })
      assert.equal(readJson(join(dest6.to, 'bot', 'state.json')).plugins.slots.browser, 'builtin:readonly')
      assert.equal(readJson(join(dest6.to, 'bot', 'state.json')).browser.active, 'readonly')

      const srcBareSlotRefs = oldHome(join(pluginRoot, 'bare-slot-refs'))
      write(join(srcBareSlotRefs, 'bot', 'state.json'), JSON.stringify({
        ...TEAM,
        plugins: { slots: { browser: 'refs' } },
      }))
      const dest7 = newHome(join(pluginRoot, 'bare-slot-refs'))
      await importTeam({ from: srcBareSlotRefs, to: dest7.to, workspace: dest7.workspace })
      assert.equal(readJson(join(dest7.to, 'bot', 'state.json')).plugins.slots.browser, 'builtin:bot-browser')

      // A portable MCP browser whose bare ID collides with a legacy alias (`refs`) is preserved as MCP, not rewritten to built-in.
      const srcMcpRefs = oldHome(join(pluginRoot, 'mcp-slot-refs'))
      write(join(srcMcpRefs, 'bot', 'state.json'), JSON.stringify({
        ...TEAM,
        plugins: {
          slots: { browser: 'refs' },
          snapshots: { refs: { id: 'refs', kind: 'mcp', slot: 'browser', name: 'Refs MCP Browser' } },
        },
      }))
      const dest8 = newHome(join(pluginRoot, 'mcp-slot-refs'))
      await importTeam({ from: srcMcpRefs, to: dest8.to, workspace: dest8.workspace })
      const imported8 = readJson(join(dest8.to, 'bot', 'state.json'))
      assert.equal(imported8.plugins.slots.browser, 'refs')
      assert.equal(imported8.plugins.snapshots.refs?.kind, 'mcp')
    } finally {
      rmSync(pluginRoot, { recursive: true, force: true })
    }
  })
})

describe('a copy that stopped', () => {
  let root, from
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'ds-bot-app-stopped-'))
    from = oldHome(root)
  })
  after(() => { rmSync(root, { recursive: true, force: true }) })

  test('a copy that stopped part way runs again', async () => {
    const { to, workspace } = newHome(root)
    write(join(to, '.import-1', 'junk.txt'), 'left over')
    write(join(to, 'sessions', '--site--', 'session-b', 'session.v4.jsonl.zstd'), 'junk')
    const summary = await importTeam({ from, to, workspace })
    assert.equal(summary.sessions, 6)
    assert.deepEqual(Object.keys(readJson(join(to, 'bot', 'state.json')).bots), ['session-a', 'session-b'])
    assert.equal(readFileSync(join(to, 'sessions', '--site--', 'session-b', 'session.v4.jsonl.zstd'), 'utf8'), 'session-b')
    assert.deepEqual(staged(to), [])
  })

  test('a stopped copy leaves no Bot team', async () => {
    const to = join(root, 'stopped')
    mkdirSync(to, { recursive: true })
    await assert.rejects(importTeam({ from, to, workspace: join(root, 'stopped-files'), signal: AbortSignal.abort() }), { name: 'AbortError' })
    assert.equal(existsSync(join(to, 'bot')), false)
    assert.deepEqual(staged(to), [])
  })

  test('a quit during the move-in leaves no Bot team, and the next copy finishes', async () => {
    const { to, workspace } = newHome(join(root, 'mid'))
    const movedIn = join(to, 'sessions', '--team--', 'session-a')
    let stopped = false
    const signal = {
      get aborted() { return stopped },
      throwIfAborted() {
        if (existsSync(movedIn)) stopped = true
        if (stopped) throw Object.assign(new Error('stopped'), { name: 'AbortError' })
      },
    }
    await assert.rejects(importTeam({ from, to, workspace, signal }), { name: 'AbortError' })
    assert.equal(Object.keys(readJson(join(to, 'bot', 'state.json')).bots).length, 0)
    assert.equal(existsSync(movedIn), true)
    assert.deepEqual(staged(to), [])
    const summary = await importTeam({ from, to, workspace })
    assert.equal(summary.sessions, 6)
    assert.deepEqual(Object.keys(readJson(join(to, 'bot', 'state.json')).bots), ['session-a', 'session-b'])
    assert.equal(readFileSync(join(movedIn, 'session.v4.jsonl.zstd'), 'utf8'), 'session-a')
    assert.deepEqual(staged(to), [])
  })

  test('a copy that failed part way removes what it staged and leaves no Bot team', async () => {
    const { to } = newHome(join(root, 'failed'))
    // The folder for the Bots' files is a file: the copy fails once the team is staged.
    const workspace = join(root, 'failed', 'a-file')
    write(workspace, 'not a folder')
    await assert.rejects(importTeam({ from, to, workspace }))
    assert.deepEqual(staged(to), [])
    assert.equal(Object.keys(readJson(join(to, 'bot', 'state.json')).bots).length, 0)
  })
})

describe('keys the data location has already', () => {
  let root
  before(() => { root = mkdtempSync(join(tmpdir(), 'ds-bot-app-keys-')) })
  after(() => { rmSync(root, { recursive: true, force: true }) })

  const importOver = async (name, credentials) => {
    const from = oldHome(join(root, name))
    const { to, workspace } = newHome(join(root, name))
    write(join(to, '.credentials.yaml'), credentials)
    return { to, summary: await importTeam({ from, to, workspace }) }
  }

  test('copies the old keys over the .credentials.yaml that only the Host\'s first start wrote', async () => {
    const { to, summary } = await importOver('host', HOST_CREDENTIALS)
    assert.equal(readFileSync(join(to, '.credentials.yaml'), 'utf8'), 'DEEPSEEK_API_KEY: fake\n')
    assert.deepEqual(summary.keys, ['.credentials.yaml', '.env'])
    assert.deepEqual(summary.keptKeys, [])
  })

  test('keeps a .credentials.yaml with a key saved since, copies the rest and reports which it kept', async () => {
    const saved = `${HOST_CREDENTIALS}refs:\n  DEEPSEEK_API_KEY: saved-since\n`
    const { to, summary } = await importOver('saved', saved)
    assert.equal(readFileSync(join(to, '.credentials.yaml'), 'utf8'), saved)
    assert.equal(readFileSync(join(to, '.env'), 'utf8'), 'X=1\n')
    assert.deepEqual(summary.keys, ['.env'])
    assert.deepEqual(summary.keptKeys, ['.credentials.yaml'])
    assert.deepEqual(readJson(join(to, 'bot', 'imported.json')).keptKeys, ['.credentials.yaml'])
  })

  test('keeps one with an account sign-in, in the old flat layout or that does not read as YAML', async () => {
    for (const [name, text] of [
      ['account', `${HOST_CREDENTIALS}  deepseek-account-platform/default:\n    kind: grant\n    payload:\n      token: saved-since\n`],
      ['flat', 'DEEPSEEK_API_KEY: saved-since\n'],
      ['broken', 'refs: [unclosed\n'],
    ]) {
      const { to, summary } = await importOver(name, text)
      assert.equal(readFileSync(join(to, '.credentials.yaml'), 'utf8'), text, name)
      assert.deepEqual(summary.keptKeys, ['.credentials.yaml'], name)
    }
  })
})

describe('Sessions an earlier import left out', () => {
  let root, from, to, ownSession
  before(async () => {
    root = mkdtempSync(join(tmpdir(), 'ds-bot-app-restore-'))
    from = oldHome(root)
    const home = newHome(root)
    to = home.to
    await importTeam({ from, to, workspace: home.workspace })
    // An import before 0.2.3 did not copy the group's own Session.
    ownSession = join(to, 'sessions', '--team--', 'session-r1')
    rmSync(ownSession, { recursive: true, force: true })
  })
  after(() => { rmSync(root, { recursive: true, force: true }) })

  test('copies the group\'s own Session from the old home, and changes nothing there', async () => {
    const oldTree = treeHash(from)
    const present = join(to, 'sessions', '--team--', 'session-a', 'session.v4.jsonl.zstd')
    write(present, 'written here since')
    write(join(to, '.restore-1', 'junk.txt'), 'left over')
    assert.deepEqual(await restoreSessions(to), { copied: ['session-r1'], newer: [] })
    assert.equal(readFileSync(join(ownSession, 'session.v4.jsonl.zstd'), 'utf8'), 'session-r1')
    assert.equal(readFileSync(present, 'utf8'), 'written here since')
    assert.deepEqual(readdirSync(to).filter(name => name.startsWith('.restore-')), [])
    assert.equal(treeHash(from), oldTree)
  })

  test('copies nothing once every Session is there', async () => {
    assert.deepEqual(await restoreSessions(to), { copied: [], newer: [] })
  })

  test('leaves a Session this DSH cannot read in the old home', async () => {
    rmSync(ownSession, { recursive: true, force: true })
    write(join(from, 'sessions', '--team--', 'session-r1', 'session.v99.jsonl.zstd'), 'newer')
    assert.deepEqual(await restoreSessions(to), { copied: [], newer: ['session-r1'] })
    assert.equal(existsSync(ownSession), false)
    rmSync(join(from, 'sessions', '--team--', 'session-r1', 'session.v99.jsonl.zstd'))
  })

  test('does nothing for data that was not imported', async () => {
    const { to: fresh } = newHome(join(root, 'fresh'))
    assert.deepEqual(await restoreSessions(fresh), { copied: [], newer: [] })
  })
})

describe('links in the old team workspace', () => {
  let root
  before(() => { root = mkdtempSync(join(tmpdir(), 'ds-bot-app-links-')) })
  after(() => { rmSync(root, { recursive: true, force: true }) })

  test('makes a package link again inside the chosen folder and gets past a link to nothing', async () => {
    const from = oldHome(root)
    const old = join(from, 'bot', 'workspace')
    write(join(old, '.pnpm', 'pkg', 'index.js'), 'package')
    mkdirSync(join(old, 'node_modules'), { recursive: true })
    const type = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(join(old, '.pnpm', 'pkg'), join(old, 'node_modules', 'pkg'), type)
    mkdirSync(join(old, '.pnpm-store'), { recursive: true })
    symlinkSync(join(root, 'gone'), join(old, '.pnpm-store', '.ignored_pkg'), type)
    const { to, workspace } = newHome(root)
    const summary = await importTeam({ from, to, workspace })
    assert.equal(summary.sessions, 6)
    assert.equal(readFileSync(join(workspace, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'package')
    assert.equal(realpathSync.native(join(workspace, 'node_modules', 'pkg')), realpathSync.native(join(workspace, '.pnpm', 'pkg')))
    assert.equal(readFileSync(join(workspace, 'notes.txt'), 'utf8'), 'old notes')
  })
})

describe('JS expressions in profile patches', () => {
  let root
  before(() => { root = mkdtempSync(join(tmpdir(), 'ds-bot-app-js-')) })
  after(() => { rmSync(root, { recursive: true, force: true }) })

  test('copies a !!js model value as the same expression, and keeps one the data location has, without a YAML warning', async () => {
    const from = oldHome(root)
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), [
      '- id: agent-default-model', '  config:', "    model: !!js process.env.X ?? 'deepseek-official/deepseek-flash'",
      '- id: sandbox-policy', '  config:', '    mode: !!js process.env.DSH_PERMISSION_MODE', '',
    ].join('\n'))
    const { to, workspace } = newHome(root)
    // DSH writes the data location's own patch too, and it may hold a !!js value.
    write(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), [
      '- id: webserver', '  config:', '    port: 0',
      '- id: ui-settings-general', '  config:', "    welcomeNoticeVersion: !!js process.env.NOTICE ?? 'seen'", '',
    ].join('\n'))
    const warnings = []
    const onWarning = (warning) => { if (/Unresolved tag/u.test(warning.message)) warnings.push(warning.message) }
    process.on('warning', onWarning)
    try {
      findTeam(from)
      await importTeam({ from, to, workspace, profile: 'desktop' })
      await new Promise(resolve => setImmediate(resolve))
    } finally {
      process.off('warning', onWarning)
    }
    assert.deepEqual(warnings, [])
    const text = readFileSync(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8')
    assert.match(text, /!!js/u)
    const rows = Object.fromEntries(parseEntryYaml(text).map(row => [row.id, row]))
    assert.deepEqual(rows['agent-default-model'].config.model, { __jsExpr: "process.env.X ?? 'deepseek-official/deepseek-flash'" })
    assert.deepEqual(rows['ui-settings-general'].config.welcomeNoticeVersion, { __jsExpr: "process.env.NOTICE ?? 'seen'" })
  })
})

describe('finding the team', () => {
  let root, from
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'ds-bot-app-find-'))
    from = oldHome(root)
  })
  after(() => { rmSync(root, { recursive: true, force: true }) })

  test('counts the Bots and groups and lists only the readable profiles with model settings', () => {
    const found = findTeam(from)
    assert.equal(found.bots, 2)
    assert.equal(found.rooms, 1)
    assert.deepEqual(found.profiles.map(entry => [entry.name, entry.rows.map(row => row.id)]), [['desktop', ['llm-pi-ai', 'agent-default-model']]])
    assert.equal(findTeam(join(root, 'none')), undefined)
  })

  test('names each Session of the team once', () => {
    assert.deepEqual(sessionIdsOf(TEAM), ['session-a', 'session-a2', 'session-b', 'session-r1', 'session-g', 'session-gone', 'session-g0'])
  })

  test('names running and settled task Sessions and their earlier parts once', () => {
    assert.deepEqual(sessionIdsOf({ bots: { bot: { id: 'bot', tasks: [
      { status: 'running', sessionId: 'task-running', segments: [{ sessionId: 'task-running-old' }, { sessionId: 'task-running' }] },
      { status: 'settled', sessionId: 'task-settled', segments: [{ sessionId: 'task-settled-old' }] },
    ] } } }), ['bot', 'task-running', 'task-running-old', 'task-settled', 'task-settled-old'])
  })

  test('ignores absent, empty and malformed tasks and task parts', () => {
    assert.deepEqual(sessionIdsOf({}), [])
    for (const tasks of [undefined, null, {}, [], [null, {}, { sessionId: '', segments: null }, { sessionId: 42, segments: {} }, { segments: [null, {}, { sessionId: false }] }]]) {
      assert.deepEqual(sessionIdsOf({ bots: { bot: { id: 'bot', tasks } } }), ['bot'])
    }
  })

  test('copies background-task Session directories for import and the check', async () => {
    const taskRoot = join(root, 'background-tasks')
    const taskFrom = oldHome(taskRoot)
    const team = readJson(join(taskFrom, 'bot', 'state.json'))
    team.bots['session-a'].tasks = [
      { status: 'running', sessionId: 'task-running', segments: [{ sessionId: 'task-running-old' }] },
      { status: 'settled', sessionId: 'task-settled', segments: [{ sessionId: 'task-settled-old' }] },
    ]
    write(join(taskFrom, 'bot', 'state.json'), JSON.stringify(team))
    const taskIds = ['task-running', 'task-running-old', 'task-settled', 'task-settled-old']
    for (const id of taskIds) write(join(taskFrom, 'sessions', '--team--', id, 'session.v4.jsonl.zstd'), id)
    const oldTree = treeHash(taskFrom)
    const check = join(taskRoot, 'check')
    const ids = await copySessions(taskFrom, team, check)
    const { to, workspace } = newHome(taskRoot)
    const summary = await importTeam({ from: taskFrom, to, workspace, profile: 'desktop' })
    assert.equal(summary.sessions, TEAM_SESSIONS.length + taskIds.length)
    for (const id of taskIds) {
      assert.ok(ids.includes(id))
      for (const home of [check, to]) assert.equal(readFileSync(join(home, 'sessions', '--team--', id, 'session.v4.jsonl.zstd'), 'utf8'), id)
    }
    assert.equal(treeHash(taskFrom), oldTree)
  })

  test('names the own Session of every group, so an imported group can be opened', () => {
    assert.ok(sessionIdsOf(TEAM).includes('session-r1'))
    assert.deepEqual(sessionIdsOf({ bots: {}, rooms: { 'session-r2': { id: 'session-r2' } } }), ['session-r2'])
  })

  test('copies only the Sessions of the team for the check, and changes nothing in the old home', async () => {
    const oldTree = treeHash(from)
    const home = join(root, 'check')
    const ids = await copySessions(from, TEAM, home)
    assert.deepEqual(ids.toSorted(), TEAM_SESSIONS.map(([, id]) => id).toSorted())
    for (const [group, id] of TEAM_SESSIONS) assert.equal(readFileSync(join(home, 'sessions', group, id, 'session.v4.jsonl.zstd'), 'utf8'), id)
    assert.equal(existsSync(join(home, 'sessions', '--team--', 'session-other')), false)
    assert.equal(treeHash(from), oldTree)
  })

  test('stops copying for the check once the app quits', async () => {
    const home = join(root, 'check-stopped')
    await assert.rejects(copySessions(from, TEAM, home, AbortSignal.abort()), { name: 'AbortError' })
    assert.equal(existsSync(join(home, 'sessions')), false)
  })

  test('takes the team for in use while a live process on this machine or a fresh lock elsewhere holds it', () => {
    const lock = join(from, 'bot', 'state.lock')
    write(lock, JSON.stringify({ pid: process.pid, host: 'here' }))
    assert.equal(teamInUse(from, { host: 'here' }), true)
    const ended = spawnSync(process.execPath, ['-e', '']).pid
    write(lock, JSON.stringify({ pid: ended, host: 'here' }))
    assert.equal(teamInUse(from, { host: 'here' }), false)
    write(lock, JSON.stringify({ pid: 1, host: 'elsewhere' }))
    assert.equal(teamInUse(from, { host: 'here' }), true)
    const old = new Date(Date.now() - 120_000)
    utimesSync(lock, old, old)
    assert.equal(teamInUse(from, { host: 'here' }), false)
    write(lock, '{"pid": ')
    assert.equal(teamInUse(from, { host: 'here' }), true, 'a lock being written')
    rmSync(lock)
    assert.equal(teamInUse(from, { host: 'here' }), false)
  })

  // #428: the pid of a holder that crashed long ago now belongs to another process.
  test('does not take a stale lock on this machine for in use, even when its pid is alive', () => {
    const lock = join(from, 'bot', 'state.lock')
    write(lock, JSON.stringify({ pid: process.pid, host: 'here' }))
    const at = statSync(lock).mtimeMs
    assert.equal(teamInUse(from, { host: 'here', now: at + 59_000 }), true)
    assert.equal(teamInUse(from, { host: 'here', now: at + 60_000 }), false)
    assert.equal(teamInUse(from, { host: 'here', now: at + 59_000, isAlive: () => false }), false)
    const asked = []
    assert.equal(teamInUse(from, { host: 'here', now: at + 120_000, isAlive: (pid) => { asked.push(pid); return true } }), false)
    assert.deepEqual(asked, [])
  })

  // #2549: a stalled holder is not a dead one. A stale lock whose recorded process identity
  // still matches the pid's kernel start time is in use; a mismatch means the pid was reused.
  test('a stale lock whose process identity still matches is in use, a reused pid is not', () => {
    const lock = join(from, 'bot', 'state.lock')
    write(lock, JSON.stringify({ pid: 4242, host: 'here', pidStart: 'start-of-4242' }))
    const at = statSync(lock).mtimeMs
    const stale = at + 120_000
    const same = { host: 'here', now: stale, isAlive: () => true, processStart: (platform, pid) => pid === 4242 ? 'start-of-4242' : undefined }
    assert.equal(teamInUse(from, same), true, 'a stalled but alive holder still owns the team')
    const reused = { ...same, processStart: () => 'start-of-the-reuser' }
    assert.equal(teamInUse(from, reused), false, 'the pid now belongs to another process')
    const opaque = { ...same, processStart: () => undefined }
    assert.equal(teamInUse(from, opaque), true, 'an identity that cannot be read is no evidence of death while the pid is alive')
    const zombie = { ...same, processStart: () => null }
    assert.equal(teamInUse(from, zombie), false, 'a confirmed exited zombie must not block import')
    let checks = 0
    const exitedMidProbe = { ...same, isAlive: () => ++checks === 1, processStart: () => undefined }
    assert.equal(teamInUse(from, exitedMidProbe), false, 'a holder exiting during the probe frees the lock on recheck')
    const opaqueDead = { ...same, isAlive: () => false, processStart: () => undefined }
    assert.equal(teamInUse(from, opaqueDead), false, 'the lock still frees at once once the pid truly dies')
    write(lock, JSON.stringify({ pid: 0, host: 'here', pidStart: 'x' }))
    utimesSync(lock, new Date(at), new Date(at))
    assert.equal(teamInUse(from, { host: 'here', now: stale }), false, 'a malformed non-positive pid is never in use')
    write(lock, JSON.stringify({ pid: 4242, host: 'here', pidStart: 'start-of-4242' }))
    utimesSync(lock, new Date(at), new Date(at))
    const dead = { ...same, isAlive: () => false }
    assert.equal(teamInUse(from, dead), false, 'a dead pid is gone whatever the identity')
    const elsewhere = { ...same, host: 'other-machine' }
    assert.equal(teamInUse(from, elsewhere), false, 'a stale lock of another machine stays gone')
    write(lock, JSON.stringify({ pid: 4242, host: 'here', pidStart: 'start-of-4242' }))
    assert.equal(teamInUse(from, { ...same, now: statSync(lock).mtimeMs + 59_000 }), true, 'a fresh lock is in use as before')
  })

  test('teamInUse protects Linux hidepid=2 / non-dumpable live holders while reclaiming dead ESRCH and Android/proot stale locks', (t) => {
    const lock = join(from, 'bot', 'state.lock')
    write(lock, JSON.stringify({ pid: 4242, host: 'here', pidStart: '424242' }))
    const stale = statSync(lock).mtimeMs + 120_000
    const selfTail = ' R 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654 19 20'
    const originalRead = fs.readFileSync
    const originalKill = process.kill
    let pidError = 'EACCES'
    let selfState = 'matching'
    let tracerComm = null
    fs.readFileSync = (file, ...args) => {
      if (typeof file === 'string' && /^\/proc\/(?:self|\d+)\/(?:stat|status|comm|cmdline)$/.test(file)) {
        if (file === '/proc/self/stat') {
          if (selfState === 'matching') return `${process.pid} (node)${selfTail}`
          if (selfState === 'mismatched') return `${process.pid + 10_000} (node)${selfTail}`
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        }
        if (file === '/proc/self/status') {
          return tracerComm === null ? 'Name:\tnode\nTracerPid:\t0\n' : 'Name:\tnode\nTracerPid:\t888\n'
        }
        if (file === '/proc/888/comm' && tracerComm !== null) return tracerComm
        if (file === '/proc/888/cmdline') return ''
        throw Object.assign(new Error('stat read failed'), { code: pidError })
      }
      return originalRead(file, ...args)
    }
    syncBuiltinESMExports()
    t.after(() => {
      fs.readFileSync = originalRead
      process.kill = originalKill
      syncBuiltinESMExports()
    })

    // 1. EACCES/EPERM stays conservative everywhere (regular Linux, proot, Android).
    for (const [label, platform, comm] of [['linux', 'linux', null], ['linux proot', 'linux', 'libproot.so\n'], ['android', 'android', null]]) {
      tracerComm = comm
      selfState = 'matching'
      for (pidError of ['EACCES', 'EPERM']) {
        assert.equal(teamInUse(from, { host: 'here', now: stale, isAlive: () => true, platform }), true, `${label} ${pidError} must keep team in use`)
      }
    }

    // 2. Regular Linux hidepid=2 / non-dumpable live holder (ENOENT/ESRCH while kill succeeds or throws EPERM) MUST keep team in use.
    tracerComm = null
    selfState = 'matching'
    for (pidError of ['ENOENT', 'ESRCH']) {
      assert.equal(teamInUse(from, { host: 'here', now: stale, isAlive: () => true, platform: 'linux' }), true, `linux ${pidError} with injected isAlive must keep team in use`)
      for (const killMode of ['ok', 'EPERM']) {
        process.kill = (target, sig) => {
          if (target === 4242 && sig === 0) {
            if (killMode === 'EPERM') throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
            return true
          }
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
        }
        assert.equal(teamInUse(from, { host: 'here', now: stale, platform: 'linux' }), true, `linux ${pidError} (${killMode}) must keep team in use`)
      }
      // Exit-during-probe race: kill transitions to ESRCH -> unused.
      let checks = 0
      assert.equal(teamInUse(from, { host: 'here', now: stale, isAlive: () => ++checks === 1, platform: 'linux' }), false, `linux ${pidError} with ESRCH recheck frees stale lock`)
    }
    process.kill = originalKill

    // 3. Android and proot-traced Linux reclaim stale locks on ENOENT/ESRCH only with PID-namespace-matching self stat.
    for (const [label, platform, comm] of [['android', 'android', null], ['linux proot', 'linux', 'libproot.so\n']]) {
      tracerComm = comm
      for (pidError of ['ENOENT', 'ESRCH']) {
        selfState = 'matching'
        assert.equal(teamInUse(from, { host: 'here', now: stale, isAlive: () => true, platform }), false, `${label} ${pidError} with matching self stat frees stale lock`)
        selfState = 'unreadable'
        assert.equal(teamInUse(from, { host: 'here', now: stale, isAlive: () => true, platform }), true, `${label} ${pidError} with unreadable procfs stays conservative`)
        selfState = 'mismatched'
        assert.equal(teamInUse(from, { host: 'here', now: stale, isAlive: () => true, platform }), true, `${label} ${pidError} with mismatched PID namespace stays conservative`)
      }
    }
  })

  // A process identity must not depend on the machine's timezone: a user crossing timezones,
  // or a DST jump, would otherwise print a different string for the very same process, and a
  // live holder would be misread as a reused pid. Only macOS' ps output is timezone-shaped at
  // all, but the rule is checked on every platform.
  test('a process identity reads the same whatever timezone the machine is in', (t) => {
    const saved = process.env.TZ
    const identity = (zone) => {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
      return processStartDefault(process.platform, process.pid)
    }
    t.after(() => {
      if (saved === undefined) delete process.env.TZ
      else process.env.TZ = saved
    })
    const baseline = identity('UTC')
    assert.equal(typeof baseline, 'string')
    assert.equal(identity('America/Los_Angeles'), baseline)
    assert.equal(identity('Asia/Shanghai'), baseline)
    assert.equal(identity(undefined), baseline)
  })

  test('procStatStart and psLstart read process identities as the host lock does', () => {
    const tail = ' S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 424242 19 20'
    assert.equal(procStatStart(`101 (node)${tail}`, 101), '424242')
    assert.equal(procStatStart(`101 (DS Bot (v2))${tail}`, 101), '424242')
    assert.equal(procStatStart(`101 (node)${tail.replace(' S ', ' Z ')}`, 101), null)
    assert.equal(procStatStart(`101 (node)${tail.replace(' S ', ' X ')}`, 101), null)
    assert.equal(procStatStart(`101 (node)${tail}`, 102), undefined)
    assert.equal(psLstart('Ss+  Wed Dec  3 10:20:30 2025    \n'), 'Wed Dec  3 10:20:30 2025')
    assert.equal(psLstart('Z+   Wed Dec  3 10:20:30 2025    \n'), null)
    assert.equal(psLstart('\n'), undefined)
  })

  // A scripted stand-in for child_process.execFileSync: steps are strings it answers as
  // stdout or Errors it throws, in call order, with every call recorded. The same helper
  // shape drives the mirrored probe in ds-bot/test/home-lock.test.js.
  const fakeExecFile = (steps) => {
    const calls = []
    const execFile = (file, args, options) => {
      calls.push({ file, args, options })
      const step = steps[calls.length - 1]
      if (step instanceof Error) throw step
      if (typeof step === 'string') return step
      throw Object.assign(new Error(`spawnSync ${file} ENOENT`), { code: 'ENOENT' })
    }
    return { calls, execFile }
  }

  // #2706: on a loaded Windows CI runner the first PowerShell cold-starts the CLR and easily
  // takes longer than a heartbeat-sized timeout, so the probe must carry a real cold-start
  // budget and trim what startup work it can (-NoLogo, -NoProfile). Because this probe only
  // ever runs for the import check — never on a hot path — the budget can be generous.
  test('the Windows probe runs PowerShell without a profile or logo and with a cold-start timeout budget', (t) => {
    const saved = process.env.SystemRoot
    process.env.SystemRoot = 'C:\\Windows'
    t.after(() => {
      if (saved === undefined) delete process.env.SystemRoot
      else process.env.SystemRoot = saved
    })
    const { calls, execFile } = fakeExecFile(['133820577300000000\n'])
    assert.equal(processStartDefault('win32', 101, { execFile }), 'win:133820577300000000')
    assert.equal(calls.length, 1)
    const [call] = calls
    assert.equal(call.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'the absolute shell under SystemRoot goes first')
    assert.deepEqual(call.args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'])
    assert.match(call.args[4], /Get-Process -Id 101/u)
    assert.equal(call.options.timeout >= 10_000, true, `a cold-starting PowerShell needs a generous budget, got ${call.options.timeout}`)
    assert.equal(call.options.windowsHide, true)
    assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'ignore'])
  })

  test('the Windows probe maps the shell answer onto the process identity tri-state', (t) => {
    const saved = process.env.SystemRoot
    delete process.env.SystemRoot
    t.after(() => {
      if (saved === undefined) delete process.env.SystemRoot
      else process.env.SystemRoot = saved
    })
    for (const [stdout, expected, label] of [
      ['EXITED\n', null, 'an exited process is confirmed dead'],
      ['DENIED\n', null, 'a foreign elevated service is treated as dead'],
      ['133820577300000000\n', 'win:133820577300000000', 'a numeric filetime is the identity'],
      ['  133820577300000000\r\n  ', 'win:133820577300000000', 'surrounding whitespace is trimmed'],
      ['\n', undefined, 'an empty answer cannot be an identity'],
      ['   \n', undefined, 'a blank answer cannot be an identity'],
      ['not-a-filetime\n', undefined, 'a non-numeric answer cannot be an identity'],
      ['12x3\n', undefined, 'a partially numeric answer cannot be an identity'],
    ]) {
      const { calls, execFile } = fakeExecFile([stdout])
      assert.equal(processStartDefault('win32', 101, { execFile }), expected, label)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].file, 'powershell.exe', 'without SystemRoot the bare shell is the only candidate')
    }
  })

  test('a timed-out or killed Windows probe fails closed and never retries the bare shell', (t) => {
    const saved = process.env.SystemRoot
    process.env.SystemRoot = 'C:\\Windows'
    t.after(() => {
      if (saved === undefined) delete process.env.SystemRoot
      else process.env.SystemRoot = saved
    })
    for (const [makeError, label] of [
      [() => Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM' }), 'an ETIMEDOUT timeout'],
      [() => Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }), 'a probe killed on its timeout without a code'],
      [() => Object.assign(new Error('exit 1'), { status: 1 }), 'a non-zero exit'],
    ]) {
      // The second step must never be consumed: the bare shell is the fallback for a
      // missing shell only, and retrying a probe that answered badly or timed out would
      // only double the stall without telling anything new.
      const { calls, execFile } = fakeExecFile([makeError(), '133820577300000000\n'])
      assert.equal(processStartDefault('win32', 101, { execFile }), undefined, `${label} fails closed, never confirms death`)
      assert.equal(calls.length, 1, `${label} must not retry the bare shell`)
    }
  })

  test('a missing absolute PowerShell falls back to the bare shell exactly once', (t) => {
    const saved = process.env.SystemRoot
    process.env.SystemRoot = 'C:\\Windows'
    t.after(() => {
      if (saved === undefined) delete process.env.SystemRoot
      else process.env.SystemRoot = saved
    })
    const enoent = () => Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' })
    {
      const { calls, execFile } = fakeExecFile([enoent(), '133820577300000000\n'])
      assert.equal(processStartDefault('win32', 101, { execFile }), 'win:133820577300000000')
      assert.deepEqual(calls.map(call => call.file), [
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        'powershell.exe',
      ], 'the bare shell answers after the absolute one is missing')
    }
    {
      const { calls, execFile } = fakeExecFile([enoent(), enoent(), '133820577300000000\n'])
      assert.equal(processStartDefault('win32', 101, { execFile }), undefined, 'a missing bare shell fails closed')
      assert.equal(calls.length, 2, 'the fallback itself is never retried')
    }
    {
      const { calls, execFile } = fakeExecFile(['133820577300000000\n', enoent()])
      assert.equal(processStartDefault('win32', 101, { execFile }), 'win:133820577300000000')
      assert.equal(calls.length, 1, 'a working first probe never pays for the fallback')
    }
  })

  test('the Windows probe never spawns a shell for a malformed pid', () => {
    const { calls, execFile } = fakeExecFile(['133820577300000000\n'])
    for (const pid of [0, -1, 1.5, NaN, 0x80000000, Number.MAX_SAFE_INTEGER]) {
      assert.equal(processStartDefault('win32', pid, { execFile }), undefined)
    }
    assert.deepEqual(calls, [])
  })

  test('the native Windows kernel32 probe uses WaitForSingleObject and GetProcessTimes without spawning PowerShell (#2857)', () => {
    const makeFakeKoffi = ({
      open = () => ({ h: 1 }),
      waitResult = 0x102,
      exitCodeOk = 1,
      exitCode = 259,
      lastError = 0,
      timesOk = 1,
      creation = 133820577300000000n,
      // Deliberately populate lpExitTime with non-zero garbage on live processes to prove we never trust it.
      exit = 0xdeadbeefcafebaben,
    } = {}) => {
      const closed = []
      const opened = []
      let currentError = lastError
      const api = {
        OpenProcess: (access, inherit, pid) => {
          opened.push({ access, inherit, pid })
          const res = typeof open === 'function' ? open({ access, inherit, pid, setError: code => { currentError = code } }) : open
          return res
        },
        WaitForSingleObject: (_h, ms) => {
          assert.equal(ms, 0)
          return waitResult
        },
        GetExitCodeProcess: (_h, lpExitCode) => {
          if (!exitCodeOk) return 0
          lpExitCode[0] = exitCode
          return 1
        },
        GetProcessTimes: (_h, lpCreation, lpExit) => {
          if (!timesOk) return 0
          lpCreation[0] = Number(creation & 0xffffffffn)
          lpCreation[1] = Number((creation >> 32n) & 0xffffffffn)
          lpExit[0] = Number(exit & 0xffffffffn)
          lpExit[1] = Number((exit >> 32n) & 0xffffffffn)
          return 1
        },
        CloseHandle: (h) => { closed.push(h); return 1 },
        GetLastError: () => currentError,
      }
      const koffi = {
        load(dll) {
          assert.equal(dll, 'kernel32.dll')
          return {
            func(sig) {
              const name = /\b(OpenProcess|WaitForSingleObject|GetExitCodeProcess|GetProcessTimes|CloseHandle|GetLastError)\b/u.exec(sig)?.[1]
              assert.ok(name, `unexpected Win32 signature: ${sig}`)
              return api[name]
            },
          }
        },
      }
      return { koffi, opened, closed }
    }

    for (const [label, createProbe, startFn, unavailable] of [
      ['app/import', createWinProcessTimeProbe, processStartDefault, WIN_NATIVE_UNAVAILABLE],
      ['ds-bot/home-lock', hostCreateWinProcessTimeProbe, hostProcessStart, HOST_WIN_NATIVE_UNAVAILABLE],
    ]) {
      // Live process: WAIT_TIMEOUT ignores undefined lpExitTime garbage, returns exact FILETIME, closes handle.
      const live = makeFakeKoffi({ creation: 133820577300000000n, waitResult: 0x102 })
      const { calls: psCalls, execFile } = fakeExecFile(['999\n'])
      assert.equal(startFn('win32', 4242, { winNative: createProbe(live.koffi), execFile }), 'win:133820577300000000', `${label}: live FILETIME`)
      assert.deepEqual(live.opened, [{ access: 0x00101000, inherit: 0, pid: 4242 }])
      assert.equal(live.closed.length, 1, `${label}: handle always closed`)
      assert.equal(psCalls.length, 0, `${label}: PowerShell not spawned when native probe succeeds`)

      // Exited process with lingering handle: WAIT_OBJECT_0 confirms dead (null).
      const exitedHandle = makeFakeKoffi({ waitResult: 0 })
      assert.equal(startFn('win32', 4242, { winNative: createProbe(exitedHandle.koffi), execFile }), null, `${label}: exited handle`)
      assert.equal(exitedHandle.closed.length, 1)

      // Unexpected WaitForSingleObject failure (WAIT_FAILED): fails closed (undefined).
      const waitFailed = makeFakeKoffi({ waitResult: 0xffffffff })
      assert.equal(startFn('win32', 4242, { winNative: createProbe(waitFailed.koffi), execFile }), undefined, `${label}: WAIT_FAILED fails closed`)
      assert.equal(waitFailed.closed.length, 1)

      // SYNCHRONIZE denied (5), fallback to PROCESS_QUERY_LIMITED_INFORMATION (0x1000) + GetExitCodeProcess.
      const limitedLive = makeFakeKoffi({
        open: ({ access, setError }) => {
          if (access === 0x00101000) { setError(5); return null }
          return { h: 2 }
        },
        exitCode: 259,
      })
      assert.equal(startFn('win32', 4242, { winNative: createProbe(limitedLive.koffi), execFile }), 'win:133820577300000000', `${label}: limited fallback live`)
      assert.deepEqual(limitedLive.opened.map(entry => entry.access), [0x00101000, 0x1000])
      assert.equal(limitedLive.closed.length, 1)

      const limitedExited = makeFakeKoffi({
        open: ({ access, setError }) => {
          if (access === 0x00101000) { setError(5); return null }
          return { h: 2 }
        },
        exitCode: 0,
      })
      assert.equal(startFn('win32', 4242, { winNative: createProbe(limitedExited.koffi), execFile }), null, `${label}: limited fallback exited`)
      assert.equal(limitedExited.closed.length, 1)

      // OpenProcess ERROR_INVALID_PARAMETER (87) -> confirmed exited (null) without retrying.
      const notFound = makeFakeKoffi({ open: () => null, lastError: 87 })
      assert.equal(startFn('win32', 4242, { winNative: createProbe(notFound.koffi), execFile }), null, `${label}: ERROR_INVALID_PARAMETER`)
      assert.equal(notFound.opened.length, 1)

      // OpenProcess ERROR_ACCESS_DENIED (5) on both rights -> foreign elevated process (null).
      const denied = makeFakeKoffi({ open: () => null, lastError: 5 })
      assert.equal(startFn('win32', 4242, { winNative: createProbe(denied.koffi), execFile }), null, `${label}: ERROR_ACCESS_DENIED`)
      assert.equal(denied.opened.length, 2)

      // Unknown Win32 error -> fail-closed (undefined) without spawning PowerShell.
      const unknown = makeFakeKoffi({ open: () => null, lastError: 1450 })
      assert.equal(startFn('win32', 4242, { winNative: createProbe(unknown.koffi), execFile }), undefined, `${label}: unknown error fails closed`)

      // GetProcessTimes failure still closes handle and respects access denied vs fail-closed.
      const timesFailed = makeFakeKoffi({ timesOk: 0, lastError: 1450 })
      assert.equal(startFn('win32', 4242, { winNative: createProbe(timesFailed.koffi), execFile }), undefined, `${label}: GetProcessTimes unknown error`)
      assert.equal(timesFailed.closed.length, 1)
      const timesDenied = makeFakeKoffi({ timesOk: 0, lastError: 5 })
      assert.equal(startFn('win32', 4242, { winNative: createProbe(timesDenied.koffi), execFile }), null, `${label}: GetProcessTimes access denied`)
      assert.equal(timesDenied.closed.length, 1)
      assert.equal(psCalls.length, 0)

      // When koffi is unavailable, transparently falls back to PowerShell.
      const fb = fakeExecFile(['133820577300000000\n'])
      assert.equal(startFn('win32', 4242, { winNative: () => unavailable, execFile: fb.execFile }), 'win:133820577300000000', `${label}: fallback to PowerShell`)
      assert.equal(fb.calls.length, 1)
    }
  })

  test('the real native Windows kernel32 probe matches processStartDefault on Windows (#2857)', { skip: process.platform !== 'win32' }, () => {
    const koffi = createRequire(import.meta.url)('koffi')
    const probe = createWinProcessTimeProbe(koffi)
    const raw = probe(process.pid)
    assert.match(String(raw), /^\d+$/u)
    assert.equal(processStartDefault('win32', process.pid), `win:${raw}`)
    assert.equal(hostProcessStart('win32', process.pid), `win:${raw}`)
  })

  test('the macOS probe pins UTC, waits a loaded-runner budget and fails closed on timeout', () => {
    {
      const { calls, execFile } = fakeExecFile(['Ss+  Wed Dec  3 10:20:30 2025\n'])
      assert.equal(processStartDefault('darwin', 101, { execFile }), 'Wed Dec  3 10:20:30 2025')
      assert.equal(calls.length, 1)
      const [call] = calls
      assert.equal(call.file, 'ps')
      assert.deepEqual(call.args, ['-o', 'state=,lstart=', '-p', '101'])
      assert.equal(call.options.timeout >= 3000, true, `ps on a loaded runner needs more than a heartbeat, got ${call.options.timeout}`)
      assert.equal(call.options.env.LC_ALL, 'C')
      assert.equal(call.options.env.TZ, 'UTC0', 'the identity must not depend on the machine timezone')
    }
    for (const step of [
      Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM' }),
      '\n',
    ]) {
      const { calls, execFile } = fakeExecFile([step, 'Ss  Wed Dec  3 10:20:30 2025\n'])
      assert.equal(processStartDefault('darwin', 101, { execFile }), undefined, 'a timed-out or empty ps fails closed')
      assert.equal(calls.length, 1, 'ps is never retried')
    }
  })

  // app/src/import.mjs and ds-bot/src/host/home-lock.js implement the very same process
  // identity contract in lockstep: the import must read a running DSH's lock exactly as the
  // host that wrote it reads it. The same scripted probes must therefore spawn the same
  // commands with the same options and land on the same tri-state answers in both copies.
  test('the process identity probes stay in lockstep with the host lock', (t) => {
    const enoent = () => Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' })
    const timedOut = () => Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM' })
    const scenarios = [
      { platform: 'win32', systemRoot: 'C:\\Windows', steps: ['133820577300000000\n'] },
      { platform: 'win32', systemRoot: 'C:\\Windows', steps: ['EXITED\n'] },
      { platform: 'win32', systemRoot: 'C:\\Windows', steps: ['DENIED\n'] },
      { platform: 'win32', systemRoot: undefined, steps: ['\n'] },
      { platform: 'win32', systemRoot: undefined, steps: ['not-a-filetime\n'] },
      { platform: 'win32', systemRoot: 'C:\\Windows', steps: [timedOut()] },
      { platform: 'win32', systemRoot: 'C:\\Windows', steps: [enoent(), '133820577300000000\n'] },
      { platform: 'win32', systemRoot: 'C:\\Windows', steps: [enoent(), enoent()] },
      { platform: 'darwin', steps: ['Ss+  Wed Dec  3 10:20:30 2025\n'] },
      { platform: 'darwin', steps: ['Z+   Wed Dec  3 10:20:30 2025\n'] },
      { platform: 'darwin', steps: [timedOut()] },
    ]
    for (const scenario of scenarios) {
      const saved = process.env.SystemRoot
      if (scenario.systemRoot === undefined) delete process.env.SystemRoot
      else process.env.SystemRoot = scenario.systemRoot
      try {
        const run = (probe) => {
          const fresh = scenario.steps.map(step => (step instanceof Error
            ? Object.assign(new Error(step.message), step)
            : step))
          const { calls, execFile } = fakeExecFile(fresh)
          return { result: probe(scenario.platform, 101, { execFile }), calls }
        }
        const app = run(processStartDefault)
        const host = run(hostProcessStart)
        const label = `${scenario.platform} with steps ${scenario.steps.map(step => (step instanceof Error ? step.message : JSON.stringify(step))).join(', ')}`
        assert.deepEqual(app.result, host.result, `the identity result diverged for ${label}`)
        assert.deepEqual(app.calls, host.calls, `the spawned probe diverged for ${label}`)
      } finally {
        if (saved === undefined) delete process.env.SystemRoot
        else process.env.SystemRoot = saved
      }
    }
    // The pure parsers must not drift either: same answers for the same kernel output.
    const tail = ' S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 424242 19 20'
    assert.deepEqual(
      ['S', 'Z', 'X'].map(state => procStatStart(`101 (node)${tail.replace(' S ', ` ${state} `)}`, 101)),
      ['S', 'Z', 'X'].map(state => hostProcStatStart(`101 (node)${tail.replace(' S ', ` ${state} `)}`, 101)),
    )
    assert.deepEqual(
      ['Ss+  Wed Dec  3 10:20:30 2025    \n', 'Z+   Wed Dec  3 10:20:30 2025    \n', '\n', '   '].map(output => psLstart(output)),
      ['Ss+  Wed Dec  3 10:20:30 2025    \n', 'Z+   Wed Dec  3 10:20:30 2025    \n', '\n', '   '].map(output => hostPsLstart(output)),
    )
  })

  test('reads DSH_HOME as DSH does', () => {
    assert.equal(userDshHome({}), join(homedir(), '.dsh'))
    assert.equal(userDshHome({ DSH_HOME: ' ' }), join(homedir(), '.dsh'))
    assert.equal(userDshHome({ DSH_HOME: '~/dsh-x' }), join(homedir(), 'dsh-x'))
  })

  test('sessionIdsOf includes room relay rollovers (room.sessionId, room.parts) and task inheritedSegments', () => {
    const ids = sessionIdsOf({
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-p2',
          segments: [{ sessionId: 'b1-p1' }],
          tasks: [{
            id: 't1',
            sessionId: 't1-p2',
            segments: [{ sessionId: 't1-p1' }],
            inheritedSegments: [{ sessionId: 'b1-inherited' }],
          }],
        },
      },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-relay-p2',
          parts: [{ sessionId: 'r1-relay-p1' }],
          sessions: { b1: 'r1-b1-p2' },
          segments: { b1: [{ sessionId: 'r1-b1-p1' }] },
        },
      },
    })
    for (const expected of ['b1', 'b1-p1', 'b1-p2', 't1-p1', 't1-p2', 'b1-inherited', 'r1', 'r1-relay-p1', 'r1-relay-p2', 'r1-b1-p1', 'r1-b1-p2']) {
      assert.ok(ids.includes(expected), `missing ${expected}`)
    }
  })

  test('replace: true archives an existing bot directory before swapping the staged import into place', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-'))
    t.after(() => { rmSync(root, { recursive: true, force: true }) })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's-dsh' } }, rooms: { r1: { id: 'r1', name: 'Room' } } }))
    write(join(from, 'sessions', 'g', 's-dsh', 'notes.txt'), 'imported-chat')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing', sessionId: 's-dsh' } }, rooms: {} }))
    write(join(to, 'bot', 'custom.txt'), 'keep-in-backup')
    write(join(to, 'sessions', 'g', 's-dsh', 'notes.txt'), 'existing-chat-before-reimport')

    // Default replace: false still refuses to overwrite an existing team.
    await assert.rejects(() => importTeam({ from, to, workspace }), /already has a Bot team/)

    const summary = await importTeam({ from, to, workspace, replace: true })
    assert.equal(summary.bots, 1)
    assert.equal(summary.rooms, 1)
    assert.ok(typeof summary.backup === 'string' && existsSync(summary.backup), 'backup directory created')
    assert.ok(typeof summary.backupSessions === 'string' && existsSync(summary.backupSessions), 'replaced same-ID session backup directory created')
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.dsh1.name, 'Imported')
    assert.equal(readFileSync(join(to, 'sessions', 'g', 's-dsh', 'notes.txt'), 'utf8'), 'imported-chat')
    assert.equal(readJson(join(summary.backup, 'state.json')).bots.old1.name, 'Existing')
    assert.equal(readFileSync(join(summary.backup, 'custom.txt'), 'utf8'), 'keep-in-backup')
    assert.equal(readFileSync(join(summary.backupSessions, 'g', 's-dsh', 'notes.txt'), 'utf8'), 'existing-chat-before-reimport', 'prior same-ID chat preserved in backup outside stage')
    assert.deepEqual(staged(to), [])
    assert.equal(readFileSync(join(from, 'bot', 'state.json'), 'utf8').includes('Imported'), true, 'source DSH untouched')
  })

  test('replace: true leaves existing bot data and cordis.patch.yml intact on abort and restores backup if final swap or model write fails', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-rollback-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    const originalPatch = '- id: agent-default-model\n  config:\n    model: original-model\n'
    const importedPatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'
    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's-dsh' } }, rooms: {} }))
    write(join(from, 'sessions', 'g', 's-dsh', 'notes.txt'), 'imported-chat')
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), importedPatch)
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing' } }, rooms: {} }))
    write(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), originalPatch)

    // Mid-import abort (after sessions move starts, before swap) never mutates target bot or cordis.patch.yml.
    const movedSession = join(to, 'sessions', 'g', 's-dsh')
    let abortedMid = false
    const midAbort = {
      get aborted() { return abortedMid },
      throwIfAborted() {
        if (existsSync(movedSession)) abortedMid = true
        if (abortedMid) throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      },
    }
    await assert.rejects(() => importTeam({ from, to, workspace, profile: 'desktop', replace: true, signal: midAbort }), { name: 'AbortError' })
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Existing')
    assert.equal(readFileSync(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8'), originalPatch)
    assert.deepEqual(readdirSync(to).filter(name => name.startsWith('bot-backup-')), [])

    // Failure during the second rename restores the backed-up bot directory and leaves cordis.patch.yml untouched.
    const realRename = disk.promises.rename
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (src.includes('.import-') && dst === join(to, 'bot')) throw new Error('simulated swap failure')
      return realRename(src, dst)
    })
    const { importTeam: importWithSwapFailure } = await import('../src/import.mjs?replace-rollback')
    await assert.rejects(() => importWithSwapFailure({ from, to, workspace, profile: 'desktop', replace: true }), /simulated swap failure/)
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Existing')
    assert.equal(readFileSync(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8'), originalPatch)
    assert.deepEqual(staged(to), [])

    // Failure while committing cordis.patch.yml rolls back bot/ from backup and preserves original cordis.patch.yml.
    t.mock.restoreAll()
    syncBuiltinESMExports()
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (dst === join(to, 'profiles', 'ds-bot', 'cordis.patch.yml')) throw new Error('simulated patch commit failure')
      return realRename(src, dst)
    })
    const { importTeam: importWithPatchFailure } = await import('../src/import.mjs?replace-patch-rollback')
    await assert.rejects(() => importWithPatchFailure({ from, to, workspace, profile: 'desktop', replace: true }), /simulated patch commit failure/)
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Existing')
    assert.equal(readFileSync(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8'), originalPatch)
    assert.deepEqual(staged(to), [])

    // Double failure (swap fails AND restoring backup fails) surfaces backupPath in the thrown error message.
    t.mock.restoreAll()
    syncBuiltinESMExports()
    let seenBackupPath
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (src === join(to, 'bot') && dst.includes('bot-backup-')) {
        seenBackupPath = dst
        return realRename(src, dst)
      }
      if (src.includes('.import-') && dst === join(to, 'bot')) throw new Error('simulated swap failure')
      if (src === seenBackupPath && dst === join(to, 'bot')) throw new Error('simulated restore failure')
      return realRename(src, dst)
    })
    const { importTeam: importWithDoubleFailure } = await import('../src/import.mjs?replace-double-failure')
    await assert.rejects(
      () => importWithDoubleFailure({ from, to, workspace, profile: 'desktop', replace: true }),
      (error) => {
        assert.ok(seenBackupPath, 'backup path was created')
        assert.match(error.message, /simulated swap failure/u)
        assert.match(error.message, /simulated restore failure/u)
        assert.ok(error.message.includes(seenBackupPath), 'error message includes backupPath')
        return true
      },
    )
  })

  test('replace: true rolls back same-ID sessions, keys, attachments, and workspace on abort or writeModelPatch failure and cleans up temp patch files', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-full-rollback-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    const originalPatch = '- id: agent-default-model\n  config:\n    model: original-model\n'
    const importedPatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'

    write(join(from, 'bot', 'state.json'), JSON.stringify({
      bots: {
        dsh1: { id: 'dsh1', name: 'Imported1', sessionId: 's-shared' },
        dsh2: { id: 'dsh2', name: 'Imported2', sessionId: 's-new' },
      },
      rooms: {},
    }))
    write(join(from, 'sessions', 'g', 's-shared', 'notes.txt'), 'imported-shared-session')
    write(join(from, 'sessions', 'g', 's-new', 'notes.txt'), 'imported-new-session')
    write(join(from, 'attachments', 'ab', 'new-att'), 'imported-attachment')
    write(join(from, 'bot', 'workspace', 'new-work.txt'), 'imported-work')
    write(join(from, 'bot', 'workspace', 'keep-work.txt'), 'imported-overwrite-attempt')
    write(join(from, '.credentials.yaml'), 'DEEPSEEK_API_KEY: imported-key\n')
    write(join(from, '.env'), 'IMPORTED=1\n')
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), importedPatch)

    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing' } }, rooms: {} }))
    write(join(to, 'sessions', 'g', 's-shared', 'notes.txt'), 'existing-shared-session')
    write(join(to, 'attachments', 'ab', 'keep-att'), 'existing-attachment')
    write(join(to, '.credentials.yaml'), HOST_CREDENTIALS)
    write(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), originalPatch)
    write(join(workspace, 'keep-work.txt'), 'existing-work')

    const assertCleanOriginalState = () => {
      assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Existing')
      assert.equal(readFileSync(join(to, 'sessions', 'g', 's-shared', 'notes.txt'), 'utf8'), 'existing-shared-session')
      assert.equal(existsSync(join(to, 'sessions', 'g', 's-new')), false)
      assert.equal(readFileSync(join(to, 'attachments', 'ab', 'keep-att'), 'utf8'), 'existing-attachment')
      assert.equal(existsSync(join(to, 'attachments', 'ab', 'new-att')), false)
      assert.equal(readFileSync(join(to, '.credentials.yaml'), 'utf8'), HOST_CREDENTIALS)
      assert.equal(existsSync(join(to, '.env')), false)
      assert.equal(readFileSync(join(workspace, 'keep-work.txt'), 'utf8'), 'existing-work')
      assert.equal(existsSync(join(workspace, 'new-work.txt')), false)
      assert.equal(readFileSync(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8'), originalPatch)
      assert.deepEqual(readdirSync(to).filter(name => name.startsWith('bot-backup-')), [])
      assert.deepEqual(staged(to), [])
    }

    // 1. Abort mid-commit after the shared-ID session is replaced: everything rolls back cleanly.
    const sharedSessionFile = join(to, 'sessions', 'g', 's-shared', 'notes.txt')
    let abortedAfterShared = false
    const abortMidSession = {
      get aborted() { return abortedAfterShared },
      throwIfAborted() {
        if (existsSync(sharedSessionFile) && readFileSync(sharedSessionFile, 'utf8') === 'imported-shared-session') {
          abortedAfterShared = true
        }
        if (abortedAfterShared) throw Object.assign(new Error('cancelled-mid-session'), { name: 'AbortError' })
      },
    }
    await assert.rejects(
      () => importTeam({ from, to, workspace, profile: 'desktop', replace: true, signal: abortMidSession }),
      { name: 'AbortError' },
    )
    assertCleanOriginalState()

    // 2. writeFile(temp) failure during writeModelPatch cleans up temp file and rolls back every directory.
    const realWriteFile = disk.promises.writeFile
    t.mock.method(disk.promises, 'writeFile', async (path, data, options) => {
      if (typeof path === 'string' && path.includes('.cordis.patch.yml.import-')) {
        await realWriteFile(path, 'partial', options)
        throw Object.assign(new Error('simulated ENOSPC on temp patch'), { code: 'ENOSPC' })
      }
      return realWriteFile(path, data, options)
    })
    const { importTeam: importWithPatchWriteFailure } = await import('../src/import.mjs?replace-patch-write-failure')
    await assert.rejects(
      () => importWithPatchWriteFailure({ from, to, workspace, profile: 'desktop', replace: true }),
      /simulated ENOSPC on temp patch/u,
    )
    assertCleanOriginalState()
    const leftoverTempPatches = readdirSync(join(to, 'profiles', 'ds-bot')).filter(name => name.includes('.cordis.patch.yml.import-'))
    assert.deepEqual(leftoverTempPatches, [], 'temp cordis.patch.yml file cleaned up after writeFile failure')
  })

  test('replace: false writes cordis.patch.yml before swapping bot/ so retrying after writeModelPatch failure succeeds', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-first-run-patch-retry-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    const originalPatch = '- id: agent-default-model\n  config:\n    model: original-model\n'
    const importedPatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's1' } }, rooms: {} }))
    write(join(from, 'sessions', 'g', 's1', 'notes.txt'), 'imported-chat')
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), importedPatch)
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: {}, rooms: {} }))
    write(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), originalPatch)

    let failOnce = true
    const realWriteFile = disk.promises.writeFile
    t.mock.method(disk.promises, 'writeFile', async (path, data, options) => {
      if (failOnce && typeof path === 'string' && path.includes('.cordis.patch.yml.import-')) {
        failOnce = false
        throw Object.assign(new Error('simulated first-run ENOSPC'), { code: 'ENOSPC' })
      }
      return realWriteFile(path, data, options)
    })
    const { importTeam: importWithTransientPatchFailure } = await import('../src/import.mjs?first-run-patch-retry')

    await assert.rejects(
      () => importWithTransientPatchFailure({ from, to, workspace, profile: 'desktop' }),
      /simulated first-run ENOSPC/u,
    )
    // bot/ was not swapped yet, so the target still has no bots and retrying without replace succeeds.
    assert.deepEqual(readJson(join(to, 'bot', 'state.json')).bots, {})
    assert.equal(readFileSync(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8'), originalPatch)

    const summary = await importWithTransientPatchFailure({ from, to, workspace, profile: 'desktop' })
    assert.equal(summary.bots, 1)
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.dsh1.name, 'Imported')
    assert.match(readFileSync(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8'), /imported-model/u)
  })

  test('replace: false restores or removes cordis.patch.yml if a later step fails after writeModelPatch succeeds', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-first-run-patch-rollback-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const toExisting = join(root, 'data-existing')
    const toFresh = join(root, 'data-fresh')
    const workspace = join(root, 'workspace')
    const originalPatch = '- id: agent-default-model\n  config:\n    model: original-model\n'
    const importedPatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's1' } }, rooms: {} }))
    write(join(from, 'sessions', 'g', 's1', 'notes.txt'), 'imported-chat')
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), importedPatch)

    write(join(toExisting, 'bot', 'state.json'), JSON.stringify({ bots: {}, rooms: {} }))
    write(join(toExisting, 'profiles', 'ds-bot', 'cordis.patch.yml'), originalPatch)
    write(join(toFresh, 'bot', 'state.json'), JSON.stringify({ bots: {}, rooms: {} }))

    const realRename = disk.promises.rename
    let failSessionMove = true
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (failSessionMove && typeof dst === 'string' && dst.endsWith(join('sessions', 'g', 's1'))) {
        throw Object.assign(new Error('simulated session move failure'), { code: 'EIO' })
      }
      return realRename(src, dst)
    })
    const { importTeam: importWithSessionFailure } = await import('../src/import.mjs?first-run-session-fail-rollback-patch')

    // Case 1: existing cordis.patch.yml is restored to its original content.
    await assert.rejects(
      () => importWithSessionFailure({ from, to: toExisting, workspace, profile: 'desktop' }),
      /simulated session move failure/u,
    )
    assert.deepEqual(readJson(join(toExisting, 'bot', 'state.json')).bots, {})
    assert.equal(readFileSync(join(toExisting, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8'), originalPatch)

    // Case 2: when cordis.patch.yml did not exist beforehand, it is removed on failure.
    await assert.rejects(
      () => importWithSessionFailure({ from, to: toFresh, workspace, profile: 'desktop' }),
      /simulated session move failure/u,
    )
    assert.deepEqual(readJson(join(toFresh, 'bot', 'state.json')).bots, {})
    assert.equal(existsSync(join(toFresh, 'profiles', 'ds-bot', 'cordis.patch.yml')), false)

    // Retrying without replace still succeeds once the transient session error clears.
    failSessionMove = false
    const summary = await importWithSessionFailure({ from, to: toExisting, workspace, profile: 'desktop' })
    assert.equal(summary.bots, 1)
    assert.equal(readJson(join(toExisting, 'bot', 'state.json')).bots.dsh1.name, 'Imported')
    assert.match(readFileSync(join(toExisting, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8'), /imported-model/u)
  })

  test('replace: true preserves displaced session and key backups outside stage when rollback rename fails', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-restore-fail-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    const importedPatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's-shared' } }, rooms: {} }))
    write(join(from, 'sessions', 'g', 's-shared', 'notes.txt'), 'imported-chat')
    write(join(from, '.credentials.yaml'), 'DEEPSEEK_API_KEY: imported-key\n')
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), importedPatch)

    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing', sessionId: 's-shared' } }, rooms: {} }))
    write(join(to, 'sessions', 'g', 's-shared', 'notes.txt'), 'pre-import-chat')
    write(join(to, '.credentials.yaml'), HOST_CREDENTIALS)

    const realRename = disk.promises.rename
    let savedSessionPath
    let savedKeyPath
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (dst.includes('-sessions') && src === join(to, 'sessions', 'g', 's-shared')) {
        savedSessionPath = dst
        return realRename(src, dst)
      }
      if (dst.includes('-keys') && src === join(to, '.credentials.yaml')) {
        savedKeyPath = dst
        return realRename(src, dst)
      }
      if (dst === join(to, 'profiles', 'ds-bot', 'cordis.patch.yml')) {
        throw new Error('simulated patch commit failure')
      }
      if (src === savedSessionPath && dst === join(to, 'sessions', 'g', 's-shared')) {
        throw Object.assign(new Error('simulated session EBUSY'), { code: 'EBUSY' })
      }
      if (src === savedKeyPath && dst === join(to, '.credentials.yaml')) {
        throw Object.assign(new Error('simulated key EBUSY'), { code: 'EBUSY' })
      }
      return realRename(src, dst)
    })
    const { importTeam: importWithRestoreFailure } = await import('../src/import.mjs?replace-session-key-restore-fail')

    await assert.rejects(
      () => importWithRestoreFailure({ from, to, workspace, profile: 'desktop', replace: true }),
      (error) => {
        assert.match(error.message, /simulated patch commit failure/u)
        assert.match(error.message, /simulated session EBUSY/u)
        assert.match(error.message, /simulated key EBUSY/u)
        assert.ok(savedSessionPath && error.message.includes(savedSessionPath), 'error surfaces preserved session backup path')
        assert.ok(savedKeyPath && error.message.includes(savedKeyPath), 'error surfaces preserved key backup path')
        return true
      },
    )
    // Stage is cleaned up, while un-restored session and key backups survive outside stage.
    assert.deepEqual(staged(to), [])
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Existing')
    assert.equal(readFileSync(join(savedSessionPath, 'notes.txt'), 'utf8'), 'pre-import-chat')
    assert.equal(readFileSync(savedKeyPath, 'utf8'), HOST_CREDENTIALS)
  })

  test('replace: true aborts and rolls back when cancelled during attachments copy before bot swap', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-abort-attachments-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    const originalPatch = '- id: agent-default-model\n  config:\n    model: original-model\n'
    const importedPatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's1' } }, rooms: {} }))
    write(join(from, 'sessions', 'g', 's1', 'notes.txt'), 'imported-chat')
    write(join(from, 'attachments', 'a.bin'), 'att-a')
    write(join(from, 'attachments', 'b.bin'), 'att-b')
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), importedPatch)

    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing', sessionId: 's1' } }, rooms: {} }))
    write(join(to, 'sessions', 'g', 's1', 'notes.txt'), 'pre-import-chat')
    write(join(to, 'attachments', 'keep.bin'), 'keep')
    write(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), originalPatch)

    const controller = new AbortController()
    const realCopyFile = disk.promises.copyFile
    t.mock.method(disk.promises, 'copyFile', async (src, dst, ...rest) => {
      if (typeof dst === 'string' && dst === join(to, 'attachments', 'a.bin')) {
        controller.abort()
      }
      return realCopyFile(src, dst, ...rest)
    })
    const { importTeam: importWithAttachmentAbort } = await import('../src/import.mjs?replace-abort-attachments')

    await assert.rejects(
      () => importWithAttachmentAbort({ from, to, workspace, profile: 'desktop', replace: true, signal: controller.signal }),
      (error) => error?.name === 'AbortError',
    )

    assert.deepEqual(staged(to), [])
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Existing')
    assert.equal(readFileSync(join(to, 'sessions', 'g', 's1', 'notes.txt'), 'utf8'), 'pre-import-chat')
    assert.equal(readFileSync(join(to, 'attachments', 'keep.bin'), 'utf8'), 'keep')
    assert.equal(existsSync(join(to, 'attachments', 'a.bin')), false)
    assert.equal(existsSync(join(to, 'attachments', 'b.bin')), false)
    assert.equal(readFileSync(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8'), originalPatch)
    assert.deepEqual(readdirSync(to).filter(name => name.startsWith('bot-backup-')), [])
  })

  test('replace: true does not mark existing attachment as created when lstat throws non-ENOENT', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-lstat-eperm-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's1' } }, rooms: {} }))
    write(join(from, 'attachments', 'keep.bin'), 'from-dsh')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing', sessionId: 's1' } }, rooms: {} }))
    write(join(to, 'attachments', 'keep.bin'), 'original-user-file')

    const realLstat = disk.promises.lstat
    t.mock.method(disk.promises, 'lstat', async (path, ...rest) => {
      if (path === join(to, 'attachments', 'keep.bin')) {
        throw Object.assign(new Error('simulated EPERM'), { code: 'EPERM' })
      }
      return realLstat(path, ...rest)
    })
    const { importTeam: importWithLstatError } = await import('../src/import.mjs?replace-lstat-eperm')

    await assert.rejects(
      () => importWithLstatError({ from, to, workspace, replace: true }),
      (error) => error?.code === 'EPERM',
    )
    assert.equal(readFileSync(join(to, 'attachments', 'keep.bin'), 'utf8'), 'original-user-file')
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Existing')
  })

  test('replace: false keeps existing key when cp throws ERR_FS_CP_EEXIST', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-key-eexist-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported' } }, rooms: {} }))
    write(join(from, '.env'), 'FROM_KEY=1\n')
    mkdirSync(to, { recursive: true })

    const realCp = disk.promises.cp
    t.mock.method(disk.promises, 'cp', async (src, dst, options) => {
      if (dst === join(to, '.env')) {
        writeFileSync(dst, 'CONCURRENT_USER_KEY=1\n')
        throw Object.assign(new Error('file already exists'), { code: 'ERR_FS_CP_EEXIST' })
      }
      return realCp(src, dst, options)
    })
    const { importTeam: importWithKeyRace } = await import('../src/import.mjs?key-eexist')

    const summary = await importWithKeyRace({ from, to, workspace, replace: false })
    assert.equal(readFileSync(join(to, '.env'), 'utf8'), 'CONCURRENT_USER_KEY=1\n')
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.dsh1.name, 'Imported')
    assert.deepEqual(summary.keys, [])
    assert.deepEqual(summary.keptKeys, ['.env'])
    const persisted = readJson(join(to, 'bot', 'imported.json'))
    assert.deepEqual(persisted.keys, [])
    assert.deepEqual(persisted.keptKeys, ['.env'])
  })

  test('writeModelPatch preserves existing file permissions and symlink target', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-patch-perms-symlink-'))
    t.after(() => { rmSync(root, { recursive: true, force: true }) })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    const externalPatch = join(root, 'external-cordis.patch.yml')
    const importedPatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported' } }, rooms: {} }))
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), importedPatch)
    write(externalPatch, '- id: custom-plugin\n  config:\n    keep: true\n')
    if (process.platform !== 'win32') chmodSync(externalPatch, 0o600)
    mkdirSync(join(to, 'profiles', 'ds-bot'), { recursive: true })
    symlinkSync(externalPatch, join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'))

    await importTeam({ from, to, workspace, profile: 'desktop', replace: true })

    const linkStat = lstatSync(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'))
    assert.equal(linkStat.isSymbolicLink(), true, 'cordis.patch.yml remains a symlink')
    assert.match(readFileSync(externalPatch, 'utf8'), /imported-model/u)
    assert.match(readFileSync(externalPatch, 'utf8'), /custom-plugin/u)
    if (process.platform !== 'win32') {
      assert.equal(statSync(externalPatch).mode & 0o777, 0o600, 'original file permissions preserved')
    }
  })

  test('replace: true aborts and rolls back bot/ and cordis.patch.yml if cancelled during rename or writeModelPatch', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-abort-commit-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    const originalPatch = '- id: agent-default-model\n  config:\n    model: original-model\n'
    const importedPatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported' } }, rooms: {} }))
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), importedPatch)
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing' } }, rooms: {} }))
    write(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), originalPatch)

    const controller = new AbortController()
    const realRename = disk.promises.rename
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      const result = await realRename(src, dst)
      if (dst === join(to, 'profiles', 'ds-bot', 'cordis.patch.yml')) {
        controller.abort()
      }
      return result
    })
    const { importTeam: importWithPatchAbort } = await import('../src/import.mjs?replace-abort-patch')

    await assert.rejects(
      () => importWithPatchAbort({ from, to, workspace, profile: 'desktop', replace: true, signal: controller.signal }),
      (error) => error?.name === 'AbortError',
    )
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Existing')
    assert.equal(readFileSync(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8'), originalPatch)
    assert.deepEqual(readdirSync(to).filter(name => name.startsWith('bot-backup-')), [])
  })

  test('replace: true rollback does not delete unrelated sibling files created under missing workspace ancestor', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-ancestor-safe-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const parent = join(root, 'new-parent')
    const workspace = join(parent, 'team')
    const siblingFile = join(parent, 'other-app', 'keep.txt')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported' } }, rooms: {} }))
    write(join(from, 'bot', 'workspace', 'copied.txt'), 'copied')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing' } }, rooms: {} }))

    const realRename = disk.promises.rename
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (dst === join(to, 'bot')) {
        write(siblingFile, 'do-not-delete')
        throw new Error('simulated bot swap failure')
      }
      return realRename(src, dst)
    })
    const { importTeam: importWithAncestorSibling } = await import('../src/import.mjs?replace-ancestor-safe')

    await assert.rejects(
      () => importWithAncestorSibling({ from, to, workspace, replace: true }),
      /simulated bot swap failure/u,
    )
    assert.equal(existsSync(workspace), false, 'empty workspace directory removed')
    assert.equal(readFileSync(siblingFile, 'utf8'), 'do-not-delete', 'concurrent sibling under ancestor preserved')
  })

  test('replace: true surfaces restoreModelPatch failure in rollback error message', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-patch-restore-err-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    const originalPatch = '- id: agent-default-model\n  config:\n    model: original-model\n'
    const importedPatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported' } }, rooms: {} }))
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), importedPatch)
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing' } }, rooms: {} }))
    write(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), originalPatch)

    const controller = new AbortController()
    const realRename = disk.promises.rename
    let patchRenameCalls = 0
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (dst === join(to, 'profiles', 'ds-bot', 'cordis.patch.yml')) {
        patchRenameCalls += 1
        if (patchRenameCalls === 1) {
          const result = await realRename(src, dst)
          controller.abort()
          return result
        }
        throw Object.assign(new Error('simulated patch restore EPERM'), { code: 'EPERM' })
      }
      return realRename(src, dst)
    })
    const { importTeam: importWithPatchRestoreFailure } = await import('../src/import.mjs?replace-patch-restore-err')

    await assert.rejects(
      () => importWithPatchRestoreFailure({ from, to, workspace, profile: 'desktop', replace: true, signal: controller.signal }),
      (error) => {
        assert.match(error.message, /failed to restore model settings at .*cordis\.patch\.yml: simulated patch restore EPERM/u)
        return true
      },
    )
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Existing')
  })

  test('dangling symlink cordis.patch.yml rollback removes external target and preserves symlink in both modes', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-dangling-patch-rollback-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const importedPatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'
    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's1' } }, rooms: {} }))
    write(join(from, 'sessions', 'g', 's1', 'notes.txt'), 'imported-chat')
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), importedPatch)

    for (const replaceMode of [false, true]) {
      const to = join(root, replaceMode ? 'data-replace' : 'data-first-run')
      const workspace = join(root, replaceMode ? 'ws-replace' : 'ws-first-run')
      const patchLink = join(to, 'profiles', 'ds-bot', 'cordis.patch.yml')
      const externalParent = join(root, replaceMode ? 'ext-replace' : 'ext-first-run')
      const externalTarget = join(externalParent, 'nested', 'cordis.patch.yml')
      const relTarget = relative(dirname(patchLink), externalTarget)

      write(
        join(to, 'bot', 'state.json'),
        JSON.stringify({ bots: replaceMode ? { old1: { id: 'old1', name: 'Existing' } } : {}, rooms: {} }),
      )
      mkdirSync(dirname(patchLink), { recursive: true })
      symlinkSync(relTarget, patchLink)

      const controller = new AbortController()
      const realRename = disk.promises.rename
      t.mock.method(disk.promises, 'rename', async (src, dst) => {
        if (!replaceMode && typeof dst === 'string' && dst.endsWith(join('sessions', 'g', 's1'))) {
          throw Object.assign(new Error('simulated session move failure'), { code: 'EIO' })
        }
        const result = await realRename(src, dst)
        if (replaceMode && dst === externalTarget) controller.abort()
        return result
      })
      const { importTeam: importWithDanglingSymlink } = await import(`../src/import.mjs?dangling-patch-${String(replaceMode)}`)

      await assert.rejects(
        () => importWithDanglingSymlink({ from, to, workspace, profile: 'desktop', replace: replaceMode, signal: controller.signal }),
        (error) => (replaceMode ? error?.name === 'AbortError' : /simulated session move failure/u.test(error.message)),
      )
      t.mock.restoreAll()
      syncBuiltinESMExports()

      assert.equal(lstatSync(patchLink).isSymbolicLink(), true, 'original dangling symlink preserved')
      assert.equal(readlinkSync(patchLink), relTarget, 'symlink target unchanged')
      assert.equal(existsSync(externalTarget), false, 'newly created external target removed')
      assert.equal(existsSync(externalParent), false, 'newly created empty external parent dirs cleaned up')
    }
  })

  test('replace: false surfaces restoreModelPatch failure in thrown rollback error', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-first-run-patch-restore-err-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    const originalPatch = '- id: agent-default-model\n  config:\n    model: original-model\n'
    const importedPatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's1' } }, rooms: {} }))
    write(join(from, 'sessions', 'g', 's1', 'notes.txt'), 'imported-chat')
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), importedPatch)
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: {}, rooms: {} }))
    write(join(to, 'profiles', 'ds-bot', 'cordis.patch.yml'), originalPatch)

    const realRename = disk.promises.rename
    let patchRenameCalls = 0
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (dst === join(to, 'profiles', 'ds-bot', 'cordis.patch.yml')) {
        patchRenameCalls += 1
        if (patchRenameCalls === 1) return realRename(src, dst)
        throw Object.assign(new Error('simulated non-replace patch restore EPERM'), { code: 'EPERM' })
      }
      if (typeof dst === 'string' && dst.endsWith(join('sessions', 'g', 's1'))) {
        throw Object.assign(new Error('simulated session move failure'), { code: 'EIO' })
      }
      return realRename(src, dst)
    })
    const { importTeam: importWithNonReplaceRestoreFailure } = await import('../src/import.mjs?first-run-patch-restore-err')

    await assert.rejects(
      () => importWithNonReplaceRestoreFailure({ from, to, workspace, profile: 'desktop' }),
      (error) => {
        assert.match(error.message, /simulated session move failure/u)
        assert.match(error.message, /failed to restore model settings at .*cordis\.patch\.yml: simulated non-replace patch restore EPERM/u)
        assert.ok(error.cause instanceof Error)
        assert.match(error.cause.message, /simulated session move failure/u)
        return true
      },
    )
  })

  test('replace: true rejects workspace inside <to>/bot without moving or deleting existing workspace', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-workspace-inside-bot-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(to, 'bot', 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's1' } }, rooms: {} }))
    write(join(from, 'bot', 'workspace', 'imported.txt'), 'from-dsh')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing' } }, rooms: {} }))
    write(join(workspace, 'existing.txt'), 'keep-me')

    await assert.rejects(
      () => importTeam({ from, to, workspace, replace: true }),
      /cannot be inside/u,
    )
    assert.equal(readFileSync(join(workspace, 'existing.txt'), 'utf8'), 'keep-me')
    assert.equal(existsSync(join(workspace, 'imported.txt')), false)
    assert.equal(JSON.parse(readFileSync(join(to, 'bot', 'state.json'), 'utf8')).bots.old1.name, 'Existing')
  })

  test('replace: true preserves .env and user-updated .credentials.yaml written after prepareKeys', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-key-race-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported' } }, rooms: {} }))
    write(join(from, '.env'), 'FROM_KEY=1\n')
    write(join(from, '.credentials.yaml'), 'version: 1\nrecords:\n  deepseek/default:\n    apiKey: from-key\n')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing' } }, rooms: {} }))
    write(join(to, '.credentials.yaml'), 'version: 1\nrecords:\n  client-connection/grant: host-only\n')

    const realRename = disk.promises.rename
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      const result = await realRename(src, dst)
      if (src === join(to, 'bot') && typeof dst === 'string' && dst.includes('bot-backup-')) {
        writeFileSync(join(to, '.env'), 'CONCURRENT_USER_ENV=1\n')
        writeFileSync(join(to, '.credentials.yaml'), 'version: 1\nrecords:\n  openai/default:\n    apiKey: user-added\n')
      }
      return result
    })
    const { importTeam: importWithReplaceKeyRace } = await import('../src/import.mjs?replace-key-race')

    const summary = await importWithReplaceKeyRace({ from, to, workspace, replace: true })
    assert.equal(readFileSync(join(to, '.env'), 'utf8'), 'CONCURRENT_USER_ENV=1\n')
    assert.match(readFileSync(join(to, '.credentials.yaml'), 'utf8'), /user-added/u)
    assert.doesNotMatch(readFileSync(join(to, '.credentials.yaml'), 'utf8'), /from-key/u)
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.dsh1.name, 'Imported')
    assert.deepEqual(summary.keys, [])
    assert.deepEqual(summary.keptKeys, ['.credentials.yaml', '.env'])
    const persisted = readJson(join(to, 'bot', 'imported.json'))
    assert.deepEqual(persisted.keys, [])
    assert.deepEqual(persisted.keptKeys, ['.credentials.yaml', '.env'])
  })

  test('replace: true avoids colliding with existing -sessions or -keys backup directories', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-backup-suffix-collision-'))
    t.after(() => {
      t.mock.restoreAll()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's1' } }, rooms: {} }))
    write(join(from, 'sessions', 'g', 's1', 'notes.txt'), 'imported-chat')
    write(join(from, '.credentials.yaml'), 'version: 1\nrecords:\n  deepseek/default:\n    apiKey: from-key\n')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing', sessionId: 's1' } }, rooms: {} }))
    write(join(to, 'sessions', 'g', 's1', 'notes.txt'), 'existing-chat')
    write(join(to, '.credentials.yaml'), 'version: 1\nrecords:\n  client-connection/grant: host-only\n')

    const fixedIso = '2026-12-28T00:00:00.000Z'
    const fixedStamp = fixedIso.replace(/[:.]/gu, '-')
    const preExistingSessions = join(to, `bot-backup-${fixedStamp}-sessions`)
    const preExistingKeys = join(to, `bot-backup-${fixedStamp}-keys`)
    write(join(preExistingSessions, 'keep.txt'), 'prior-sessions-backup')
    write(join(preExistingKeys, 'keep.txt'), 'prior-keys-backup')

    t.mock.method(Date.prototype, 'toISOString', () => fixedIso)
    const summary = await importTeam({ from, to, workspace, replace: true })

    assert.equal(readFileSync(join(preExistingSessions, 'keep.txt'), 'utf8'), 'prior-sessions-backup')
    assert.equal(readFileSync(join(preExistingKeys, 'keep.txt'), 'utf8'), 'prior-keys-backup')
    assert.equal(summary.backup, join(to, `bot-backup-${fixedStamp}-1`))
    assert.equal(summary.backupSessions, join(to, `bot-backup-${fixedStamp}-1-sessions`))
    assert.equal(readFileSync(join(summary.backupSessions, 'g', 's1', 'notes.txt'), 'utf8'), 'existing-chat')
  })

  test('resolveModelPatchTarget throws ELOOP on symlink cycle or deep symlink chain without overwriting symlinks', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-patch-eloop-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported' } }, rooms: {} }))
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: agent-default-model\n  config:\n    model: imported-model\n')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing' } }, rooms: {} }))

    // 1. Two-hop symlink cycle (cordis.patch.yml -> hop.yml -> cordis.patch.yml).
    const patchDir = join(to, 'profiles', 'ds-bot')
    mkdirSync(patchDir, { recursive: true })
    const patchLink = join(patchDir, 'cordis.patch.yml')
    const hopLink = join(patchDir, 'hop.yml')
    symlinkSync('hop.yml', patchLink)
    symlinkSync('cordis.patch.yml', hopLink)

    await assert.rejects(
      () => importTeam({ from, to, workspace, profile: 'desktop', replace: true }),
      (error) => error?.code === 'ELOOP',
    )
    assert.equal(lstatSync(patchLink).isSymbolicLink(), true)
    assert.equal(lstatSync(hopLink).isSymbolicLink(), true)

    // 2. Deep dangling symlink chain (>40 hops) must also reject with ELOOP rather than overwriting a link.
    rmSync(patchDir, { recursive: true, force: true })
    mkdirSync(patchDir, { recursive: true })
    symlinkSync('hop-1.yml', patchLink)
    for (let i = 1; i <= 42; i += 1) {
      symlinkSync(`hop-${String(i + 1)}.yml`, join(patchDir, `hop-${String(i)}.yml`))
    }
    await assert.rejects(
      () => importTeam({ from, to, workspace, profile: 'desktop', replace: true }),
      (error) => error?.code === 'ELOOP',
    )
    assert.equal(lstatSync(join(patchDir, 'hop-40.yml')).isSymbolicLink(), true)
  })

  test('replace: true succeeds and backs up when existing target bot/state.json is corrupt', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-corrupt-state-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported' } }, rooms: {} }))
    write(join(to, 'bot', 'state.json'), '{truncated-corrupt-json')

    const summary = await importTeam({ from, to, workspace, replace: true })
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.dsh1.name, 'Imported')
    assert.ok(summary.backup)
    assert.equal(readFileSync(join(summary.backup, 'state.json'), 'utf8'), '{truncated-corrupt-json')
  })

  test('replace: true rollback removes newly created empty sessions/<group> and sessions/ directories', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-empty-session-dir-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({
      bots: {
        dsh1: { id: 'dsh1', name: 'Imported1', sessionId: 's-1' },
        dsh2: { id: 'dsh2', name: 'Imported2', sessionId: 's-2' },
      },
      rooms: {},
    }))
    write(join(from, 'sessions', 'new-group', 's-1', 'notes.txt'), 'chat-1')
    write(join(from, 'sessions', 'new-group', 's-2', 'notes.txt'), 'chat-2')
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: agent-default-model\n  config:\n    model: imported-model\n')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing' } }, rooms: {} }))

    const realRename = disk.promises.rename
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (dst === join(to, 'profiles', 'ds-bot', 'cordis.patch.yml')) throw new Error('simulated patch failure')
      return realRename(src, dst)
    })
    const { importTeam: importWithFailure } = await import('../src/import.mjs?empty-session-group-rollback')
    await assert.rejects(() => importWithFailure({ from, to, workspace, profile: 'desktop', replace: true }), /simulated patch failure/)
    assert.equal(existsSync(join(to, 'sessions', 'new-group')), false, 'newly created empty sessions/<group> should be removed on rollback')
    assert.equal(existsSync(join(to, 'sessions')), false, 'newly created empty sessions/ root should be removed on rollback')
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Existing')

    // If sessions/ already existed with another group, rollback removes only the newly created group directory.
    write(join(to, 'sessions', 'existing-group', 'keep-s', 'notes.txt'), 'keep')
    await assert.rejects(() => importWithFailure({ from, to, workspace, profile: 'desktop', replace: true }), /simulated patch failure/)
    assert.equal(existsSync(join(to, 'sessions', 'new-group')), false)
    assert.equal(readFileSync(join(to, 'sessions', 'existing-group', 'keep-s', 'notes.txt'), 'utf8'), 'keep')
  })

  test('teamInUse returns false for released: true lock markers in both fresh and stale branches', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-lock-released-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const lockPath = join(root, 'bot', 'state.lock')
    write(lockPath, JSON.stringify({ host: 'this-host', pid: 4242, pidStart: 'boot-1', released: true }))
    const mtimeMs = statSync(lockPath).mtimeMs
    // Fresh lock (within LOCK_STALE_MS) with live PID and even foreign host is free when released: true.
    assert.equal(teamInUse(root, { host: 'this-host', now: mtimeMs + 1000, isAlive: () => true }), false)
    assert.equal(teamInUse(root, { host: 'other-host', now: mtimeMs + 1000, isAlive: () => true }), false)
    // Stale lock (past LOCK_STALE_MS) with matching pidStart and live PID is also free when released: true.
    assert.equal(
      teamInUse(root, { host: 'this-host', now: mtimeMs + 120_000, isAlive: () => true, processStart: () => 'boot-1' }),
      false,
    )
  })

  test('sessionIdsOf rejects path traversal and absolute session IDs so import never deletes parent dirs', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-session-traversal-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    const maliciousTeam = {
      bots: {
        b1: {
          id: '..',
          name: 'Evil',
          sessionId: '../escape',
          segments: [{ sessionId: '.' }, { sessionId: '/etc/passwd' }, { sessionId: 'safe-1' }],
        },
      },
      rooms: {
        r1: { id: '..\\..\\escape', sessionId: 'a/../b' },
      },
    }
    assert.deepEqual(sessionIdsOf(maliciousTeam), ['safe-1'])

    write(join(from, 'bot', 'state.json'), JSON.stringify(maliciousTeam))
    write(join(from, 'sessions', 'g', 'safe-1', 'notes.txt'), 'ok')
    write(join(to, 'sessions', 'other-group', 'untouched', 'keep.txt'), 'must-stay')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Old' } }, rooms: {} }))

    const summary = await importTeam({ from, to, workspace, replace: true })
    assert.equal(summary.sessions, 1)
    assert.equal(readFileSync(join(to, 'sessions', 'g', 'safe-1', 'notes.txt'), 'utf8'), 'ok')
    assert.equal(readFileSync(join(to, 'sessions', 'other-group', 'untouched', 'keep.txt'), 'utf8'), 'must-stay')
  })

  test('replace: true moveSessionDirs failure restores displaced session without deleting target', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-move-session-fail-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's1' } }, rooms: {} }))
    write(join(from, 'sessions', 'g', 's1', 'notes.txt'), 'incoming')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing', sessionId: 's1' } }, rooms: {} }))
    write(join(to, 'sessions', 'g', 's1', 'notes.txt'), 'existing-chat')

    const realRename = disk.promises.rename
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (typeof src === 'string' && src.includes('.import-') && dst === join(to, 'sessions', 'g', 's1')) {
        throw Object.assign(new Error('simulated rename failure'), { code: 'EIO' })
      }
      return realRename(src, dst)
    })
    const { importTeam: importWithRenameFail } = await import('../src/import.mjs?move-session-rename-fail')

    await assert.rejects(() => importWithRenameFail({ from, to, workspace, replace: true }), /simulated rename failure/)
    assert.equal(readFileSync(join(to, 'sessions', 'g', 's1', 'notes.txt'), 'utf8'), 'existing-chat')
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Existing')
  })

  test('replace: true rollback preserves concurrently created files inside newly created directories and skips EEXIST files', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-concurrent-rollback-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported' } }, rooms: {} }))
    write(join(from, 'attachments', 'sub', 'imported.bin'), 'from-dsh')
    write(join(from, 'attachments', 'sub', 'raced.bin'), 'from-dsh-raced')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Existing' } }, rooms: {} }))

    const realCopyFile = disk.promises.copyFile
    t.mock.method(disk.promises, 'copyFile', async (src, dst, ...rest) => {
      if (dst === join(to, 'attachments', 'sub', 'raced.bin')) {
        // Simulate a concurrent process creating both `raced.bin` and an unrelated sibling inside `sub/`.
        writeFileSync(dst, 'concurrent-winner')
        writeFileSync(join(to, 'attachments', 'sub', 'local-sibling.txt'), 'keep-me')
      }
      return realCopyFile(src, dst, ...rest)
    })
    const realRename = disk.promises.rename
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (typeof src === 'string' && src.includes('.import-') && dst === join(to, 'bot')) {
        throw new Error('simulated bot swap failure')
      }
      return realRename(src, dst)
    })
    const { importTeam: importWithRace } = await import('../src/import.mjs?concurrent-dir-rollback')

    await assert.rejects(() => importWithRace({ from, to, workspace, replace: true }), /simulated bot swap failure/)
    assert.equal(existsSync(join(to, 'attachments', 'sub', 'imported.bin')), false, 'newly created imported file removed')
    assert.equal(readFileSync(join(to, 'attachments', 'sub', 'raced.bin'), 'utf8'), 'concurrent-winner', 'concurrent EEXIST winner preserved')
    assert.equal(readFileSync(join(to, 'attachments', 'sub', 'local-sibling.txt'), 'utf8'), 'keep-me', 'concurrent sibling in newly created dir preserved')
  })

  test('staging never mutates read-only source when from/bot or state.json is a symlink', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-symlink-source-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const realSourceBot = join(root, 'real-source-bot')
    const realState = join(root, 'real-state.json')
    const originalState = JSON.stringify({ bots: { b1: { id: 'b1', name: 'SourceBot' } }, rooms: {}, workspaceId: 'keep-ws', agents: { a1: {} } })
    write(realState, originalState)
    mkdirSync(realSourceBot, { recursive: true })
    symlinkSync(realState, join(realSourceBot, 'state.json'))

    const from = join(root, 'dsh')
    mkdirSync(from, { recursive: true })
    symlinkSync(realSourceBot, join(from, 'bot'), process.platform === 'win32' ? 'junction' : 'dir')

    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    mkdirSync(to, { recursive: true })

    await importTeam({ from, to, workspace, currentVersion: '1.2.3' })
    assert.equal(readFileSync(realState, 'utf8'), originalState, 'source state.json must remain untouched')
    assert.equal(existsSync(join(realSourceBot, 'imported.json')), false, 'imported.json must not be written into source bot/')
    const imported = readJson(join(to, 'bot', 'state.json'))
    assert.equal(imported.workspaceId, undefined)
    assert.equal(imported.lastSeenVersion, '1.2.3')
  })

  test('prepareModelRows is deferred until after workspace copy and rejects symlinks into source DSH home', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-model-patch-guards-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { b1: { id: 'b1', name: 'Imported' } }, rooms: {} }))
    write(join(from, 'bot', 'workspace', 'a.txt'), 'hello')
    const sourceProfile = join(from, 'profiles', 'desktop', 'cordis.patch.yml')
    const sourcePatch = '- id: agent-default-model\n  config:\n    model: imported-model\n'
    write(sourceProfile, sourcePatch)

    // 1. Concurrent edit to cordis.patch.yml during workspace copy is preserved.
    const destPatch = join(to, 'profiles', 'ds-bot', 'cordis.patch.yml')
    write(destPatch, '- id: custom-plugin\n  config:\n    value: before\n')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Old' } }, rooms: {} }))
    let editedDuringWorkspace = false
    await importTeam({
      from,
      to,
      workspace,
      profile: 'desktop',
      replace: true,
      onProgress: () => {
        if (!editedDuringWorkspace && existsSync(workspace)) {
          editedDuringWorkspace = true
          writeFileSync(destPatch, '- id: custom-plugin\n  config:\n    value: concurrent-edit\n')
        }
      },
    })
    assert.equal(editedDuringWorkspace, true)
    const merged = readFileSync(destPatch, 'utf8')
    assert.match(merged, /concurrent-edit/, 'concurrent edit made during workspace copy must be preserved')
    assert.match(merged, /imported-model/)

    // 2. Symlinked cordis.patch.yml pointing into source DSH home is rejected without modifying source.
    const to2 = join(root, 'data2')
    mkdirSync(join(to2, 'profiles', 'ds-bot'), { recursive: true })
    symlinkSync(sourceProfile, join(to2, 'profiles', 'ds-bot', 'cordis.patch.yml'))
    write(join(to2, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Old' } }, rooms: {} }))
    await assert.rejects(
      () => importTeam({ from, to: to2, workspace: join(root, 'ws2'), profile: 'desktop', replace: true }),
      /Refusing to write model settings into source DSH home/,
    )
    assert.equal(readFileSync(sourceProfile, 'utf8'), sourcePatch, 'source DSH profile must remain untouched')
  })

  test('replace: true persists transaction journal on rollback failure and removes it on clean commit', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-journal-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { b1: { id: 'b1', name: 'Imported', sessionId: 's1' } }, rooms: {} }))
    write(join(from, 'sessions', 'g', 's1', 'notes.txt'), 'imported')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Old', sessionId: 's1' } }, rooms: {} }))
    write(join(to, 'sessions', 'g', 's1', 'notes.txt'), 'existing')

    // Clean commit leaves no journal file behind.
    await importTeam({ from, to, workspace, replace: true })
    assert.deepEqual(readdirSync(to).filter(name => name.startsWith('.import-journal-')), [])

    // Failed rollback retains journal with rollback-failed status, restoreErrors, and backupPaths.
    const to2 = join(root, 'data2')
    write(join(to2, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Old', sessionId: 's1' } }, rooms: {} }))
    write(join(to2, 'sessions', 'g', 's1', 'notes.txt'), 'existing')

    const realRename = disk.promises.rename
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (typeof src === 'string' && src.includes('.import-') && dst === join(to2, 'bot')) {
        throw Object.assign(new Error('simulated swap failure'), { code: 'EBUSY' })
      }
      if (typeof src === 'string' && src.includes('bot-backup-') && dst === join(to2, 'bot')) {
        throw new Error('simulated restore failure')
      }
      return realRename(src, dst)
    })
    const { importTeam: importWithJournalFail } = await import('../src/import.mjs?journal-rollback-fail')

    let caught
    await assert.rejects(async () => {
      try {
        await importWithJournalFail({ from, to: to2, workspace: join(root, 'ws2'), replace: true })
      } catch (err) {
        caught = err
        throw err
      }
    }, /simulated restore failure/)
    assert.equal(caught?.rollbackFailed, true)
    assert.equal(caught?.code, 'EBUSY', 'combined rollbackFailed error preserves cause error.code')
    assert.ok(typeof caught?.journalPath === 'string' && existsSync(caught.journalPath), 'journal persisted on rollback failure')
    const journal = readJson(caught.journalPath)
    assert.equal(journal.status, 'rollback-failed')
    assert.ok(Array.isArray(journal.restoreErrors) && journal.restoreErrors.length > 0)
    assert.ok(Array.isArray(journal.backupPaths) && journal.backupPaths.length > 0)
  })

  test('replace: true commitKeys persists journal immediately on backup and marks restoreOnly when inner restore fails', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-commit-keys-restore-only-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { b1: { id: 'b1', name: 'Imported' } }, rooms: {} }))
    write(join(from, 'bot', '.keep'), 'ok')
    write(join(from, '.credentials.yaml'), 'version: 1\nrecords:\n  openai/key:\n    value: from-dsh\n')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Old' } }, rooms: {} }))
    write(join(to, '.credentials.yaml'), 'version: 1\nrecords:\n  client-connection/grant:\n    value: host-only\n')

    const targetCreds = join(to, '.credentials.yaml')
    const realRename = disk.promises.rename
    let journalBeforeStagedRename
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (typeof src === 'string' && src.includes('.import-') && dst === targetCreds) {
        // Journal must already record keysBackupDir right after rename(target, saved).
        const journalFile = readdirSync(to).find(name => name.startsWith('.import-journal-'))
        if (journalFile !== undefined) journalBeforeStagedRename = readJson(join(to, journalFile))
        // Simulate a concurrent file appearing at target before staged rename fails.
        writeFileSync(targetCreds, 'concurrent-external-credentials')
        throw Object.assign(new Error('simulated key rename EBUSY'), { code: 'EBUSY' })
      }
      if (typeof src === 'string' && src.includes('-keys') && dst === targetCreds) {
        throw Object.assign(new Error('simulated key restore EPERM'), { code: 'EPERM' })
      }
      return realRename(src, dst)
    })
    const { importTeam: importWithKeyRestoreFail } = await import('../src/import.mjs?commit-keys-restore-only')

    let caught
    await assert.rejects(async () => {
      try {
        await importWithKeyRestoreFail({ from, to, workspace, replace: true })
      } catch (err) {
        caught = err
        throw err
      }
    }, /simulated key restore EPERM/)

    assert.ok(journalBeforeStagedRename?.keysBackupDir, 'journal persisted keysBackupDir immediately after rename(target, saved)')
    assert.equal(caught?.rollbackFailed, true)
    assert.equal(caught?.code, 'EBUSY')
    assert.equal(readFileSync(targetCreds, 'utf8'), 'concurrent-external-credentials', 'outer rollback must not delete target when marked restoreOnly')
    const journal = readJson(caught.journalPath)
    assert.equal(journal.status, 'rollback-failed')
    assert.equal(journal.keys.some(entry => entry.target === targetCreds && entry.restoreOnly === true), true)
    assert.ok(existsSync(join(journal.keysBackupDir, '.credentials.yaml')), 'original key backup preserved in keysBackupDir')
  })

  test('sessionIdsOf rejects trailing dots, trailing spaces, and colon segments', () => {
    const ids = sessionIdsOf({
      bots: {
        b1: { id: 'ok-bot', sessionId: 'session-ok' },
        b2: { id: '.. ', sessionId: '...' },
        b3: { id: '. ', sessionId: 'session-a.' },
        b4: { id: 'session-a ', sessionId: 'bad:id' },
      },
      rooms: {
        r1: { id: 'room-ok', sessionId: 'nested/.. /child' },
      },
    })
    assert.deepEqual(ids.sort(), ['ok-bot', 'room-ok', 'session-ok'])
  })

  test('replace: true rollback without prior bot folder does not format backupPath as undefined', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-no-backup-rollback-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')
    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { b1: { id: 'b1', name: 'Imported' } }, rooms: {} }))
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: agent-default-model\n  config:\n    model: m1\n')
    mkdirSync(to, { recursive: true })

    const targetBot = join(to, 'bot')
    const realWriteFile = disk.promises.writeFile
    const realRm = disk.promises.rm
    t.mock.method(disk.promises, 'writeFile', async (path, ...rest) => {
      if (typeof path === 'string' && path.includes('.cordis.patch.yml.import-')) {
        throw Object.assign(new Error('simulated patch ENOSPC'), { code: 'ENOSPC' })
      }
      return realWriteFile(path, ...rest)
    })
    t.mock.method(disk.promises, 'rm', async (path, ...rest) => {
      if (path === targetBot && existsSync(targetBot)) {
        throw Object.assign(new Error('simulated targetBot EBUSY'), { code: 'EBUSY' })
      }
      return realRm(path, ...rest)
    })
    const { importTeam: importWithNoBackupFail } = await import('../src/import.mjs?no-backup-rollback-msg')

    let caught
    await assert.rejects(async () => {
      try {
        await importWithNoBackupFail({ from, to, workspace, profile: 'desktop', replace: true })
      } catch (err) {
        caught = err
        throw err
      }
    }, /failed to revert swapped bot folder/)
    assert.equal(caught?.rollbackFailed, true)
    assert.equal(caught.message.includes('from undefined'), false, 'must never interpolate undefined backupPath')
  })

  test('recoverImportJournals restores bot, sessions, and keys from an interrupted journal and respects restoreOnly', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-recover-journal-'))
    t.after(() => { rmSync(root, { recursive: true, force: true }) })
    const to = join(root, 'data')
    const backupBot = join(to, 'bot-backup-2026-01-01')
    const sessionsBackupDir = `${backupBot}-sessions`
    const keysBackupDir = `${backupBot}-keys`
    const journalPath = join(to, '.import-journal-bot-backup-2026-01-01.json')

    // Simulate interrupted replace import: new partial bot in place, old bot in backup,
    // replaced session in sessionsBackupDir, and a restoreOnly key where target already exists.
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { new1: { id: 'new1', name: 'Partial' } }, rooms: {} }))
    write(join(backupBot, 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'Original' } }, rooms: {} }))
    write(join(to, 'sessions', 'g', 's1', 'log.txt'), 'interrupted-new')
    write(join(sessionsBackupDir, 'g', 's1', 'log.txt'), 'original-chat')
    write(join(to, '.credentials.yaml'), 'concurrent-user-creds')
    write(join(keysBackupDir, '.credentials.yaml'), 'old-host-creds')
    write(journalPath, JSON.stringify({
      status: 'in-progress',
      backupPath: backupBot,
      botBackedUp: true,
      botSwapped: true,
      sessionsBackupDir,
      sessions: [{ target: join(to, 'sessions', 'g', 's1'), saved: join(sessionsBackupDir, 'g', 's1') }],
      keysBackupDir,
      keys: [{ target: join(to, '.credentials.yaml'), saved: join(keysBackupDir, '.credentials.yaml'), restoreOnly: true }],
    }))

    const result = await recoverImportJournals(to)
    assert.equal(result.recovered, 1)
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'Original')
    assert.equal(readFileSync(join(to, 'sessions', 'g', 's1', 'log.txt'), 'utf8'), 'original-chat')
    assert.equal(readFileSync(join(to, '.credentials.yaml'), 'utf8'), 'concurrent-user-creds', 'restoreOnly must not overwrite existing target')
    assert.equal(existsSync(journalPath), false, 'journal deleted after clean recovery')
    assert.equal(existsSync(backupBot), false)
    assert.equal(existsSync(sessionsBackupDir), false)
    assert.equal(existsSync(keysBackupDir), false)
  })

  test('partial rollback failure clears restored items from journal so startup recoverImportJournals preserves original bot, sessions, and keys', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-partial-rollback-recover-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({
      bots: {
        dsh1: { id: 'dsh1', name: 'Imported1', sessionId: 's1' },
        dsh2: { id: 'dsh2', name: 'Imported2', sessionId: 's2' },
      },
      rooms: {},
    }))
    write(join(from, 'sessions', 'g', 's1', 'log.txt'), 'imported-s1')
    write(join(from, 'sessions', 'g', 's2', 'log.txt'), 'imported-s2')
    write(join(from, '.credentials.yaml'), 'version: 1\nrecords:\n  openai/key:\n    value: from-dsh\n')
    write(join(from, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: agent-default-model\n  config:\n    model: m1\n')

    write(join(to, 'bot', 'state.json'), JSON.stringify({
      bots: {
        old1: { id: 'old1', name: 'OriginalTeam', sessionId: 's1' },
        old2: { id: 'old2', name: 'OriginalBot2', sessionId: 's2' },
      },
      rooms: {},
    }))
    write(join(to, 'sessions', 'g', 's1', 'log.txt'), 'original-s1')
    write(join(to, 'sessions', 'g', 's2', 'log.txt'), 'original-s2')
    write(join(to, '.credentials.yaml'), HOST_CREDENTIALS)

    const realRename = disk.promises.rename
    let savedS2Path
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (typeof dst === 'string' && dst.includes('-sessions') && src === join(to, 'sessions', 'g', 's2')) {
        savedS2Path = dst
        return realRename(src, dst)
      }
      if (dst === join(to, 'profiles', 'ds-bot', 'cordis.patch.yml')) {
        throw Object.assign(new Error('simulated patch commit failure'), { code: 'EIO' })
      }
      // Fail restoring only s2 while bot/, s1, and .credentials.yaml restore cleanly.
      if (src === savedS2Path && dst === join(to, 'sessions', 'g', 's2')) {
        throw Object.assign(new Error('simulated s2 EBUSY'), { code: 'EBUSY' })
      }
      return realRename(src, dst)
    })
    const { importTeam: importWithPartialRollbackFail } = await import('../src/import.mjs?partial-rollback-recover')

    let caught
    await assert.rejects(async () => {
      try {
        await importWithPartialRollbackFail({ from, to, workspace, profile: 'desktop', replace: true })
      } catch (err) {
        caught = err
        throw err
      }
    }, /simulated s2 EBUSY/)

    assert.equal(caught?.rollbackFailed, true)
    assert.ok(typeof caught?.journalPath === 'string' && existsSync(caught.journalPath))
    const journal = readJson(caught.journalPath)
    assert.equal(journal.status, 'rollback-failed')
    assert.equal(journal.botSwapped, false, 'restored bot must clear botSwapped in journal')
    assert.equal(journal.botBackedUp, false, 'restored bot must clear botBackedUp in journal')
    assert.equal(journal.backupPath, undefined, 'restored bot must not keep stale backupPath')
    assert.deepEqual(journal.keys, [], 'restored keys must be removed from journal')
    assert.equal(journal.keysBackupDir, undefined, 'cleaned keysBackupDir must be omitted from journal')
    assert.equal(journal.sessions.length, 1, 'only un-restored session remains in journal')
    assert.equal(journal.sessions[0].target, join(to, 'sessions', 'g', 's2'))
    assert.equal(journal.sessions[0].restoreOnly, true)

    // Restore normal fs behavior and simulate next startup recovery.
    t.mock.restoreAll()
    syncBuiltinESMExports()

    const result = await recoverImportJournals(to)
    assert.equal(result.recovered, 1)
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'OriginalTeam', 'original bot/ preserved across startup recovery')
    assert.equal(readFileSync(join(to, 'sessions', 'g', 's1', 'log.txt'), 'utf8'), 'original-s1', 'already-restored s1 preserved')
    assert.equal(readFileSync(join(to, 'sessions', 'g', 's2', 'log.txt'), 'utf8'), 'original-s2', 'pending s2 restored on startup')
    assert.equal(readFileSync(join(to, '.credentials.yaml'), 'utf8'), HOST_CREDENTIALS, 'already-restored key preserved')
    assert.equal(existsSync(caught.journalPath), false, 'journal deleted after clean startup recovery')
    assert.equal(existsSync(journal.sessionsBackupDir), false, 'sessionsBackupDir cleaned up after recovery')
  })

  test('recoverImportJournals never deletes target bot, sessions, or keys when declared backups are missing and prunes recovered entries', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-recover-guard-'))
    t.after(() => { rmSync(root, { recursive: true, force: true }) })
    const to = join(root, 'data')
    const missingBackupBot = join(to, 'bot-backup-2026-01-01')
    const sessionsBackupDir = `${missingBackupBot}-sessions`
    const keysBackupDir = `${missingBackupBot}-keys`
    const journalPath = join(to, '.import-journal-bot-backup-2026-01-01.json')

    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'OriginalTeam' } }, rooms: {} }))
    write(join(to, 'sessions', 'g', 's-missing', 'log.txt'), 'original-s-missing')
    write(join(to, 'sessions', 'g', 's-valid', 'log.txt'), 'interrupted-s-valid')
    write(join(sessionsBackupDir, 'g', 's-valid', 'log.txt'), 'original-s-valid')
    write(join(to, '.credentials.yaml'), 'original-user-creds')
    write(journalPath, JSON.stringify({
      status: 'rollback-failed',
      backupPath: missingBackupBot,
      botBackedUp: true,
      botSwapped: true,
      sessionsBackupDir,
      sessions: [
        { target: join(to, 'sessions', 'g', 's-missing'), saved: join(sessionsBackupDir, 'g', 's-missing') },
        { target: join(to, 'sessions', 'g', 's-valid'), saved: join(sessionsBackupDir, 'g', 's-valid') },
      ],
      keysBackupDir,
      keys: [
        { target: join(to, '.credentials.yaml'), saved: join(keysBackupDir, '.credentials.yaml') },
      ],
    }))

    let caught
    await assert.rejects(async () => {
      try {
        await recoverImportJournals(to)
      } catch (err) {
        caught = err
        throw err
      }
    }, /bot backup is missing/)

    assert.equal(caught?.rollbackFailed, true)
    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'OriginalTeam', 'targetBot must not be deleted when backup is missing')
    assert.equal(readFileSync(join(to, 'sessions', 'g', 's-missing', 'log.txt'), 'utf8'), 'original-s-missing', 'session target must not be deleted when backup is missing')
    assert.equal(readFileSync(join(to, '.credentials.yaml'), 'utf8'), 'original-user-creds', 'key target must not be deleted when backup is missing')
    assert.equal(readFileSync(join(to, 'sessions', 'g', 's-valid', 'log.txt'), 'utf8'), 'original-s-valid', 'valid session backup still recovered')

    const updated = readJson(journalPath)
    assert.equal(updated.sessions.length, 1, 'recovered s-valid pruned from persisted journal')
    assert.equal(updated.sessions[0].target, join(to, 'sessions', 'g', 's-missing'))
  })

  test('replace: true aborts before mutating live data when transaction journal cannot be written', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-journal-write-fail-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({ bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's1' } }, rooms: {} }))
    write(join(from, 'sessions', 'g', 's1', 'log.txt'), 'imported-s1')
    write(join(to, 'bot', 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'OriginalTeam', sessionId: 's1' } }, rooms: {} }))
    write(join(to, 'sessions', 'g', 's1', 'log.txt'), 'original-s1')

    const realWriteFile = disk.promises.writeFile
    t.mock.method(disk.promises, 'writeFile', async (path, ...rest) => {
      if (typeof path === 'string' && path.includes('.import-journal-')) {
        throw Object.assign(new Error('simulated journal ENOSPC'), { code: 'ENOSPC' })
      }
      return realWriteFile(path, ...rest)
    })
    const { importTeam: importWithJournalWriteFail } = await import('../src/import.mjs?journal-write-enospc')

    await assert.rejects(
      () => importWithJournalWriteFail({ from, to, workspace, replace: true }),
      (error) => error?.code === 'ENOSPC' && /simulated journal ENOSPC/u.test(error.message),
    )

    assert.equal(readJson(join(to, 'bot', 'state.json')).bots.old1.name, 'OriginalTeam', 'live bot/ untouched when journal write fails')
    assert.equal(readFileSync(join(to, 'sessions', 'g', 's1', 'log.txt'), 'utf8'), 'original-s1', 'live sessions/ untouched when journal write fails')
    assert.deepEqual(readdirSync(to).filter(name => name.startsWith('bot-backup-')), [], 'no backup created before journal succeeds')
    assert.deepEqual(readdirSync(to).filter(name => name.startsWith('.import-journal-')), [], 'no partial journal left behind')
  })

  test('replace: true persists journal entries before renaming bot/, keys, and sessions so mid-rename crashes recover cleanly', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-journal-wal-'))
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    })
    const from = join(root, 'dsh')
    const to = join(root, 'data')
    const workspace = join(root, 'workspace')

    write(join(from, 'bot', 'state.json'), JSON.stringify({
      bots: { dsh1: { id: 'dsh1', name: 'Imported', sessionId: 's1' } },
      rooms: {},
    }))
    write(join(from, 'sessions', 'g', 's1', 'log.txt'), 'imported-s1')
    write(join(from, '.credentials.yaml'), 'version: 1\nrecords:\n  openai/key:\n    value: from-dsh\n')

    write(join(to, 'bot', 'state.json'), JSON.stringify({
      bots: { old1: { id: 'old1', name: 'OriginalTeam', sessionId: 's1' } },
      rooms: {},
    }))
    write(join(to, 'sessions', 'g', 's1', 'log.txt'), 'original-s1')
    write(join(to, '.credentials.yaml'), HOST_CREDENTIALS)

    const snapshots = {}
    const readCurrentJournal = () => {
      const name = readdirSync(to).find(entry => entry.startsWith('.import-journal-') && entry.endsWith('.json'))
      return name ? readJson(join(to, name)) : undefined
    }
    const realRename = disk.promises.rename
    t.mock.method(disk.promises, 'rename', async (src, dst) => {
      if (src === join(to, 'bot') && typeof dst === 'string' && dst.includes('bot-backup-')) {
        snapshots.beforeBotBackup = { journal: readCurrentJournal(), dst }
      } else if (src === join(to, '.credentials.yaml') && typeof dst === 'string' && dst.includes('-keys')) {
        snapshots.beforeKeyBackup = { journal: readCurrentJournal(), dst }
      } else if (src === join(to, 'sessions', 'g', 's1') && typeof dst === 'string' && dst.includes('-sessions')) {
        snapshots.beforeSessionBackup = { journal: readCurrentJournal(), dst }
      }
      return realRename(src, dst)
    })
    const { importTeam: importWithWalCheck } = await import('../src/import.mjs?journal-wal-check')

    await importWithWalCheck({ from, to, workspace, replace: true })

    assert.equal(snapshots.beforeBotBackup?.journal?.backupPath, snapshots.beforeBotBackup?.dst, 'backupPath persisted before rename(targetBot, backupPath)')
    assert.equal(snapshots.beforeBotBackup?.journal?.botBackedUp, false)

    assert.ok(snapshots.beforeKeyBackup?.journal?.keysBackupDir, 'keysBackupDir persisted before rename(targetKey, saved)')
    assert.deepEqual(snapshots.beforeKeyBackup?.journal?.keys, [
      { target: join(to, '.credentials.yaml'), saved: snapshots.beforeKeyBackup.dst, restoreOnly: true },
    ])

    assert.ok(snapshots.beforeSessionBackup?.journal?.sessionsBackupDir, 'sessionsBackupDir persisted before rename(targetSession, saved)')
    assert.deepEqual(snapshots.beforeSessionBackup?.journal?.sessions, [
      { target: join(to, 'sessions', 'g', 's1'), saved: snapshots.beforeSessionBackup.dst, restoreOnly: true },
    ])

    // Verify startup recoverImportJournals restores original bot/ if crash occurred right after rename(targetBot, backupPath).
    const crashDir = join(root, 'crash-bot')
    const crashBackup = join(crashDir, 'bot-backup-2026-01-01')
    const crashJournal = join(crashDir, '.import-journal-bot-backup-2026-01-01.json')
    write(join(crashBackup, 'state.json'), JSON.stringify({ bots: { old1: { id: 'old1', name: 'OriginalBot' } }, rooms: {} }))
    write(crashJournal, JSON.stringify({
      status: 'in-progress',
      backupPath: crashBackup,
      botBackedUp: false,
      botSwapped: false,
      sessions: [],
      keys: [],
    }))
    const recovered = await recoverImportJournals(crashDir)
    assert.equal(recovered.recovered, 1)
    assert.equal(readJson(join(crashDir, 'bot', 'state.json')).bots.old1.name, 'OriginalBot')
    assert.equal(existsSync(crashBackup), false)
    assert.equal(existsSync(crashJournal), false)
  })

  test('recoverImportJournals preserves untracked session and key backups instead of deleting backup dirs', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-recover-untracked-'))
    t.after(() => { rmSync(root, { recursive: true, force: true }) })
    const to = join(root, 'data')
    const sessionsBackupDir = join(to, 'bot-backup-2026-01-01-sessions')
    const keysBackupDir = join(to, 'bot-backup-2026-01-01-keys')
    const journalPath = join(to, '.import-journal-bot-backup-2026-01-01.json')

    write(join(sessionsBackupDir, 'g', 's-untracked', 'log.txt'), 'precious-chat')
    write(join(keysBackupDir, '.credentials.yaml'), 'precious-key')
    write(journalPath, JSON.stringify({
      status: 'in-progress',
      botBackedUp: false,
      botSwapped: false,
      sessionsBackupDir,
      sessions: [],
      keysBackupDir,
      keys: [],
    }))

    let caught
    await assert.rejects(async () => {
      try {
        await recoverImportJournals(to)
      } catch (err) {
        caught = err
        throw err
      }
    }, /untracked session backups remain/u)

    assert.equal(caught?.rollbackFailed, true)
    assert.ok(caught?.backupPaths?.includes(sessionsBackupDir))
    assert.ok(caught?.backupPaths?.includes(keysBackupDir))
    assert.equal(readFileSync(join(sessionsBackupDir, 'g', 's-untracked', 'log.txt'), 'utf8'), 'precious-chat')
    assert.equal(readFileSync(join(keysBackupDir, '.credentials.yaml'), 'utf8'), 'precious-key')
    assert.equal(existsSync(journalPath), true, 'journal preserved when untracked backups exist')
  })
})
