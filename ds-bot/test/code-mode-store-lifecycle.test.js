import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createRuntime } from '../index.js'
import { installBotCodeMode } from '../src/host/bot-code-mode.js'
import { ScriptOutputLedger } from '../src/host/code-mode/output.js'
import { ScriptSessionStore } from '../src/host/code-mode/session-store.js'
import { manifestEntry } from '../src/host/storage-manifest.js'
import { fakeContext } from './fake-ctx.js'

const bot = (id, name) => ({ id, sessionId: id, name, role: name, model: 'deepseek/v4', instructions: '', createdAt: 1 })
const team = () => ({
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: { m1: bot('m1', 'Chief'), b2: bot('b2', 'Writer') },
  rooms: {
    r1: { id: 'r1', name: 'Launch', named: true, members: ['m1', 'b2'], admin: 'm1', mode: 'everyone', notice: '', sessions: { m1: 'g1', b2: 'g2' }, seq: 0, log: [] },
  },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
})
const saved = value => JSON.stringify({ version: 1, entries: [{ key: 'k', json: JSON.stringify(value), desc: '', updatedAt: 1 }] })

function startHost(t, { files, logs = [], logFiles = [], lockHolder }) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-script-stores-'))
  const dir = join(home, 'script-stores')
  mkdirSync(dir)
  for (const name of files) writeFileSync(join(dir, name), saved(name))
  if (logs.length > 0 || logFiles.length > 0) {
    const logRoot = join(home, 'script-logs')
    mkdirSync(logRoot, { recursive: true })
    for (const name of logs) {
      mkdirSync(join(logRoot, name), { recursive: true })
      writeFileSync(join(logRoot, name, 'call-1.log'), 'log payload')
    }
    for (const name of logFiles) writeFileSync(join(logRoot, name), 'keep non-dir file')
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team()))
  if (lockHolder) writeFileSync(join(home, 'state.lock'), JSON.stringify(lockHolder))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, memoryReview: false }, {
    ctx,
    plugin: { apply: () => ({ disposeSync() {}, dispose() {} }) },
    config: { mode: 'layered' },
  })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, dir, list: () => readdirSync(dir).sort() }
}

test('stores of a Bot or group that is gone are removed after load, without ever being opened', async (t) => {
  const { rt, list } = startHost(t, {
    files: [
      'bot-m1.json', 'bot-b2.json', 'group-r1-b2.json',
      'bot-gone.json', 'group-gone-m1.json', 'group-r1-gone.json', 'task-t1.json', 'bot-m1.json.tmp.123.4',
      'notes.txt',
    ],
  })
  await rt.load()
  assert.deepEqual(list(), ['bot-b2.json', 'bot-m1.json', 'group-r1-b2.json', 'notes.txt'])

  rt.state.rooms.r1.members = ['m1']
  await rt.save()
  assert.deepEqual(list(), ['bot-b2.json', 'bot-m1.json', 'notes.txt'], 'b2 left the group')

  delete rt.state.rooms.r1
  await rt.save()
  assert.deepEqual(list(), ['bot-b2.json', 'bot-m1.json', 'notes.txt'])

  delete rt.state.bots.b2
  await rt.save()
  assert.deepEqual(list(), ['bot-m1.json', 'notes.txt'])
})

test('a host that only reads the team removes nothing', async (t) => {
  const files = ['bot-gone.json', 'bot-m1.json']
  const { rt, list } = startHost(t, {
    files,
    lockHolder: { pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() },
  })
  await rt.load()
  assert.notEqual(rt.readOnly(), undefined)
  assert.deepEqual(list(), files)
})

test('a host that takes the team over removes the stores of Bots the other host deleted', async (t) => {
  const { rt, list } = startHost(t, {
    files: ['bot-b2.json', 'bot-m1.json', 'group-r1-b2.json'],
    lockHolder: { pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() },
  })
  await rt.load()
  assert.equal(list().length, 3)

  // The other host deletes b2 and closes before it cleans up.
  const next = team()
  delete next.bots.b2
  next.rooms.r1.members = ['m1']
  next.revision = 2
  writeFileSync(join(rt.home, 'state.json'), JSON.stringify(next))
  rmSync(join(rt.home, 'state.lock'))
  await rt.refresh()
  assert.equal(rt.readOnly(), undefined)
  assert.deepEqual(list(), ['bot-m1.json'])
})

test('a host whose lock was taken over removes nothing, even before it notices', async (t) => {
  const { rt, list } = startHost(t, { files: ['bot-m1.json', 'bot-b2.json'] })
  await rt.load()
  const home = rt.home
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() }))
  writeFileSync(join(home, 'script-stores', 'bot-new.json'), saved('new'))
  assert.equal(rt.readOnly(), undefined)
  assert.equal(rt.teamWriteLease(), undefined)

  delete rt.state.bots.b2
  await rt.save().catch(() => {})
  assert.deepEqual(list(), ['bot-b2.json', 'bot-m1.json', 'bot-new.json'])
})

test('a store follows the write lease, reloads what another host saved, and stays gone once destroyed', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-store-unit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filePath = join(dir, 'bot-m1.json')
  let writable = false
  const store = new ScriptSessionStore({ filePath, canPersist: () => writable })
  const put = value => {
    const tx = store.beginTransaction()
    tx.set('k', value)
    tx.commit()
  }

  put('read-only')
  assert.equal(existsSync(filePath), false)

  writeFileSync(filePath, saved('from the other host'))
  store.reload()
  assert.equal(store.get('k'), 'from the other host')

  writable = true
  put('mine')
  assert.match(readFileSync(filePath, 'utf8'), /mine/)

  rmSync(filePath)
  store.reload()
  assert.equal(store.get('k'), undefined, 'the other host removed the file')

  put('mine again')
  writeFileSync(filePath, '')
  store.reload()
  assert.equal(store.get('k'), undefined, 'the file holds nothing')

  put('mine again')
  store.destroy()
  assert.throws(() => put('late script'), /Nothing was saved/)
  assert.equal(store.get('k'), undefined)
  assert.equal(existsSync(filePath), false)
})

test('script-stores is fenced from Bots and moves with the data folder', () => {
  const entry = manifestEntry('script-stores')
  assert.equal(entry.hideFromBots, true)
  assert.equal(entry.privacyTier, 'host')
  assert.equal(entry.privacyShared, true)
  assert.equal(entry.moveWithData, true)
})

test('script-logs directories are cleaned on permanent session release (not idle-unload) and pruned for deleted/orphaned sessions', async (t) => {
  // Seed logs BEFORE host startup for live sessions (m1, b2, r1, g1, g2), an orphaned deleted bot,
  // an old rolled-over part, and a non-directory file.
  const { rt } = startHost(t, {
    files: ['bot-m1.json', 'bot-b2.json'],
    logs: ['m1', 'b2', 'r1', 'g1', 'g2', 'deleted-bot', 'old-segment-1'],
    logFiles: ['README.txt'],
  })
  const logRoot = join(rt.home, 'script-logs')
  const seedLog = (dirName) => {
    const dir = join(logRoot, dirName)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'call-1.log'), 'log payload')
  }
  const listLogs = () => (existsSync(logRoot) ? readdirSync(logRoot).sort() : [])

  // 1. After load, orphaned directories are pruned while live sessions and non-directory files stay.
  await rt.load()
  assert.deepEqual(listLogs(), ['README.txt', 'b2', 'g1', 'g2', 'm1', 'r1'])

  // 2. Reversible/transient release reasons preserve script-logs; only permanent reasons delete them.
  seedLog('seg-idle')
  for (const keepReason of ['idle-unload', 'archived', 'agent-archived', 'replace', 'shutdown', 'released']) {
    rt.releaseSession('seg-idle', { reason: keepReason, force: true })
    assert.equal(existsSync(join(logRoot, 'seg-idle')), true, `${keepReason} must keep script logs`)
  }

  for (const permReason of ['part-switched', 'group-new-part', 'bot-deleted', 'room-deleted', 'task-archived', 'task-pruned']) {
    const dirName = `seg-${permReason}`
    seedLog(dirName)
    rt.releaseSession(dirName, { reason: permReason, force: true })
    assert.equal(existsSync(join(logRoot, dirName)), false, `${permReason} must delete script logs`)
  }
  rt.releaseSession('seg-idle', { reason: 'part-switched', force: true })
  assert.equal(existsSync(join(logRoot, 'seg-idle')), false, 'permanent session release must delete script logs')

  // 3. Part rollover, group member departure, and bot/room deletion prune stale script-logs on save,
  //    while in-flight switching sessions stay protected until the rollover completes.
  rt.state.bots.b2.sessionId = 'b2-part2'
  rt.state.bots.b2.segments = [{ sessionId: 'b2', endedAt: 2 }]
  rt.state.bots.b2.tasks = [{ id: 't-done', sessionId: 'task-done', status: 'done' }]
  rt.state.switching = { 'switch-old': { next: 'switch-next' } }
  rt.state.rooms.r1.members = ['m1']
  delete rt.state.rooms.r1.sessions.b2
  seedLog('b2-part2')
  seedLog('task-done')
  seedLog('switch-next')
  await rt.save()
  assert.deepEqual(listLogs(), ['README.txt', 'b2-part2', 'g1', 'm1', 'r1', 'switch-next'])

  delete rt.state.switching
  delete rt.state.rooms.r1
  delete rt.state.bots.b2
  await rt.save()
  assert.deepEqual(listLogs(), ['README.txt', 'm1'])
})

test('read-only hosts and lost-lease hosts never delete script-logs directories', async (t) => {
  // 1. Read-only host leaves orphaned script-logs untouched.
  const ro = startHost(t, {
    files: ['bot-m1.json'],
    logs: ['orphan-dir'],
    lockHolder: { pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() },
  })
  const roLogs = join(ro.rt.home, 'script-logs')
  await ro.rt.load()
  assert.equal(existsSync(join(roLogs, 'orphan-dir')), true)
  ro.rt.releaseSession('orphan-dir', { reason: 'bot-deleted', force: true })
  assert.equal(existsSync(join(roLogs, 'orphan-dir')), true)

  // 2. Host whose lock was taken over deletes nothing from script-logs.
  const lost = startHost(t, { files: ['bot-m1.json', 'bot-b2.json'], logs: ['b2'] })
  const lostLogs = join(lost.rt.home, 'script-logs')
  await lost.rt.load()
  writeFileSync(join(lost.rt.home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() }))
  delete lost.rt.state.bots.b2
  await lost.rt.save().catch(() => {})
  lost.rt.releaseSession('b2', { reason: 'bot-deleted', force: true })
  assert.equal(existsSync(join(lostLogs, 'b2')), true)
})

test('stale-agent release and async remount during scope disposal preserve live session script-logs', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-log-guards-'))
  const logRoot = join(home, 'script-logs')
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const makeAgent = (id) => {
    const agent = { session: { id } }
    const scope = createScope(ctx, agent)
    agent.ctx = scope.ctx
    t.after(() => scope.dispose())
    return agent
  }

  let releaseListener
  let releaseDisposeGate
  let blockNextDispose = false
  const fakePlugin = {
    apply(scopeCtx) {
      if (blockNextDispose) {
        blockNextDispose = false
        const gate = new Promise(resolve => { releaseDisposeGate = resolve })
        const origDispose = scopeCtx.fiber.dispose.bind(scopeCtx.fiber)
        scopeCtx.fiber.dispose = async () => {
          await gate
          return origDispose()
        }
      }
      return { disposeSync() {}, settled: Promise.resolve() }
    },
  }

  const liveBotSessions = new Set(['s-live', 's-remount'])
  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {} },
    hasLoaded: () => true,
    isBotSession: id => liveBotSessions.has(id),
    onSaved: () => () => {},
    onSessionReleased: fn => { releaseListener = fn; return () => {} },
    warn: () => {},
  }
  const fiber = ctx.plugin({
    name: 'test-log-guards',
    apply(child) {
      installBotCodeMode(rt, { ctx: child, plugin: fakePlugin, config: { mode: 'layered' } })
    },
  })
  await fiber

  // (a) Stale-agent release while a newer live agent owns the session must NOT delete script-logs.
  const oldAgent = makeAgent('s-live')
  const liveAgent = makeAgent('s-live')
  rt.scopeCodeMode(liveAgent)
  const liveLogDir = join(logRoot, 's-live')
  mkdirSync(liveLogDir, { recursive: true })
  writeFileSync(join(liveLogDir, 'c1.log'), 'live log')

  await releaseListener('s-live', { agent: oldAgent, reason: 'bot-deleted' })
  assert.equal(existsSync(join(liveLogDir, 'c1.log')), true, 'stale-agent release must preserve live agent script-logs')
  await releaseListener('s-live', { agent: oldAgent, reason: 'replace' })
  assert.equal(existsSync(join(liveLogDir, 'c1.log')), true)

  // (b) Async remount while held1.scope.dispose() is pending must preserve the newly mounted session's script-logs.
  blockNextDispose = true
  const agent1 = makeAgent('s-remount')
  const agent2 = makeAgent('s-remount')
  rt.scopeCodeMode(agent1)
  const remountLogDir = join(logRoot, 's-remount')
  mkdirSync(remountLogDir, { recursive: true })
  writeFileSync(join(remountLogDir, 'c1.log'), 'before remount')

  const pendingRelease = releaseListener('s-remount', { agent: agent1, reason: 'bot-deleted' })
  // Session is re-mounted onto agent2 before held1.scope.dispose() finishes.
  rt.scopeCodeMode(agent2)
  writeFileSync(join(remountLogDir, 'c2.log'), 'after remount')
  releaseDisposeGate()
  await pendingRelease

  assert.equal(existsSync(join(remountLogDir, 'c2.log')), true, 'async remount during release must preserve script-logs')
  await fiber.dispose()
})

test('permanent session release awaits settled run and closed ledger cannot recreate deleted script-logs', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-log-settle-'))
  const logRoot = join(home, 'script-logs')
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const agent = { session: { id: 's-cancel' } }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())

  let releaseListener
  let resolveSettled
  let capturedManager
  let capturedLogDir
  const settledPromise = new Promise(resolve => { resolveSettled = resolve })
  const fakePlugin = {
    apply(_scopeCtx, _config, options) {
      capturedManager = options.manager
      capturedLogDir = options.logDir
      return { disposeSync() {}, settled: settledPromise }
    },
  }

  let owned = true
  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {} },
    hasLoaded: () => true,
    isBotSession: id => owned && id === 's-cancel',
    onSaved: () => () => {},
    onSessionReleased: fn => { releaseListener = fn; return () => {} },
    warn: () => {},
  }
  const fiber = ctx.plugin({
    name: 'test-log-settle',
    apply(child) {
      installBotCodeMode(rt, { ctx: child, plugin: fakePlugin, config: { mode: 'layered' } })
    },
  })
  await fiber

  rt.scopeCodeMode(agent)
  const ledger = new ScriptOutputLedger({ logDir: capturedLogDir, sessionId: 's-cancel', callId: 'call-1' })
  let runAborted = false
  await capturedManager.startRun({
    sessionId: 's-cancel',
    toolCallId: 'call-1',
    startInBackground: true,
    ledger,
    executeFn: ({ runSignal }) => new Promise(resolve => {
      ledger.recordNestedResult({ handle: 'r1', toolName: 'bash', label: 'initial', value: 'started' })
      runSignal.addEventListener('abort', () => {
        runAborted = true
        resolve({ status: 'cancelled' })
      }, { once: true })
    }),
  })
  const sessionLogDir = join(logRoot, 's-cancel')
  assert.equal(existsSync(sessionLogDir), true)

  // Permanently delete session while run is in-flight: release awaits executor.settled before removing logs.
  owned = false
  const releaseTask = releaseListener('s-cancel', { agent, reason: 'bot-deleted' })
  assert.equal(runAborted, true, 'disposeSessionManager must abort in-flight run synchronously')
  assert.equal(ledger.closed, true, 'disposeSessionManager must close ledger synchronously')

  // Release waits on settledPromise before deleting directory.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(existsSync(sessionLogDir), true, 'log dir removal should wait for settled run')

  resolveSettled()
  await releaseTask
  assert.equal(existsSync(sessionLogDir), false, 'log dir must be deleted once run settles')

  // Late settling callbacks on the closed ledger must NOT recreate the deleted log directory.
  ledger.recordNestedResult({ handle: 'r2', toolName: 'bash', label: 'late', value: 'late output' })
  ledger.admitText({ value: 'x'.repeat(100_000) })
  ledger.writeLogSection('late', 'should not recreate dir')
  assert.equal(existsSync(sessionLogDir), false, 'closed ledger must never recreate deleted script-logs dir')

  await fiber.dispose()
})
