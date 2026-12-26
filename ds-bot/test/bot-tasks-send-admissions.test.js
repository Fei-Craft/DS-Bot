import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { install as installBotTasks } from '../src/host/bot-tasks.js'
import { install as installChannel } from '../src/host/channel.js'
import { install as installSessionLifecycle } from '../src/host/session-lifecycle.js'
import { fakeContext } from './fake-ctx.js'

const DS_BOT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function makeHarness({
  home,
  bots = {},
  rooms = {},
  readSessionEvidence,
  agents,
  sessions,
  withLifecycle = false,
  withChannel = false,
  onPrompt,
  teamWriteLease,
  assertTeamWriteLease,
  onBeforeLockRelease,
  onLockTakeover,
  readOnly,
} = {}) {
  const ctx = fakeContext({
    services: {
      ...(agents ? { agents } : {}),
      ...(sessions ? { sessions } : {}),
    },
  })
  const chatOwners = new Map()
  const roomOwners = new Map()
  const pastOwners = new Map()
  for (const bot of Object.values(bots)) {
    chatOwners.set(bot.sessionId ?? bot.id, bot.id)
    for (const seg of bot.segments ?? []) {
      if (seg?.sessionId) pastOwners.set(seg.sessionId, { botId: bot.id })
    }
  }
  for (const room of Object.values(rooms)) {
    roomOwners.set(room.sessionId ?? room.id, room.id)
    for (const part of room.parts ?? []) {
      const sid = typeof part === 'string' ? part : part?.sessionId
      if (sid) pastOwners.set(sid, { roomId: room.id })
    }
  }
  const warnings = []
  const rt = {
    ctx,
    home,
    config: {},
    state: { bots, rooms },
    chatOwners,
    roomOwners,
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners,
    live: new Map(),
    readOnly: readOnly ?? (() => undefined),
    ...(teamWriteLease ? { teamWriteLease } : {}),
    ...(assertTeamWriteLease ? { assertTeamWriteLease } : {}),
    ...(onBeforeLockRelease ? { onBeforeLockRelease } : {}),
    ...(onLockTakeover ? { onLockTakeover } : {}),
    botOf: id => bots[id],
    roomOf: id => rooms[id],
    chatOf: id => bots[id]?.sessionId ?? id,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    load: async () => {},
    refresh: async () => {},
    snapshot: () => ({}),
    phoneServe: () => {},
    noteFailure: () => {},
    ensureCapabilities: async () => {},
    readSessionEvidence: readSessionEvidence ?? (async () => ({ status: 'ok', persisted: true, source: 'persisted', events: [] })),
    warn: (...args) => warnings.push(args),
  }
  if (withLifecycle) installSessionLifecycle(rt)
  installBotTasks(rt)
  if (withChannel) {
    rt.confirmSessionFlushed = async () => true
    ctx.sessionController = {
      prompt: onPrompt ?? (async () => ({ accepted: true })),
    }
    installChannel(rt)
  }
  return { ctx, rt, warnings }
}

test('bot-tasks.js eliminates synchronous fsyncSync/writeSync/syncDirSync on the send-admission path', () => {
  const source = readFileSync(join(DS_BOT_ROOT, 'src/host/bot-tasks.js'), 'utf8')
  assert.doesNotMatch(source, /\bfsyncSync\b/, 'bot-tasks.js must not call fsyncSync')
  assert.doesNotMatch(source, /\bwriteSync\b/, 'bot-tasks.js must not call writeSync')
  assert.doesNotMatch(source, /\bsyncDirSync\b/, 'bot-tasks.js must not call syncDirSync')
  assert.doesNotMatch(source, /\breadFileSync\b/, 'bot-tasks.js must not call unbounded readFileSync')
})

test('recordSendAttempt awaits async disk sync before channel.js prompt() without stalling the event loop and falls back from datasync ENOSYS to sync', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-async-send-adm-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const originalOpen = fsp.open
  let releaseSyncGate
  const syncGate = new Promise((resolve) => { releaseSyncGate = resolve })
  let enteredSyncGate
  const syncGateEntered = new Promise((resolve) => { enteredSyncGate = resolve })
  let datasyncFallbacks = 0
  let syncCalls = 0
  let gatedFirstAppend = false

  t.mock.method(fsp, 'open', async (targetPath, flags, mode) => {
    const fh = await originalOpen.call(fsp, targetPath, flags, mode)
    if (String(targetPath).endsWith('send-admissions.jsonl') && flags === 'a') {
      const origSync = fh.sync.bind(fh)
      const origDatasync = fh.datasync.bind(fh)
      fh.sync = async () => {
        syncCalls += 1
        if (!gatedFirstAppend) {
          gatedFirstAppend = true
          enteredSyncGate()
          await syncGate
        }
        return origSync()
      }
      fh.datasync = async () => {
        if (datasyncFallbacks === 0) {
          datasyncFallbacks += 1
          throw Object.assign(new Error('fdatasync not supported'), { code: 'ENOSYS' })
        }
        return origDatasync()
      }
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  const promptCalls = []
  const persistedBySession = new Map()
  const host1 = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
    withChannel: true,
    readSessionEvidence: async sid => ({
      status: 'ok',
      persisted: true,
      source: 'persisted',
      events: persistedBySession.get(sid) ?? [],
    }),
    onPrompt: async ({ sessionId, requestId }) => {
      promptCalls.push({ sessionId, requestId })
      const list = persistedBySession.get(sessionId) ?? []
      list.push({ seq: list.length, type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } })
      persistedBySession.set(sessionId, list)
      return { accepted: true }
    },
  })

  // Start first send; its initial create+sync is paused at syncGate.
  const sendPromise = host1.rt.channelCall('send', {
    sessionId: 'b1',
    text: 'hello async barrier',
    requestId: 'req-barrier-1',
    fresh: true,
  })
  await syncGateEntered

  // Event loop must stay responsive while disk sync is in flight, and prompt() must NOT run yet.
  let timerTicks = 0
  await new Promise(resolve => setTimeout(() => { timerTicks += 1; resolve() }, 5))
  assert.equal(timerTicks, 1, 'event loop must keep servicing timers while send-admissions sync is pending')
  assert.deepEqual(promptCalls, [], 'channel.js must await recordSendAttempt durability BEFORE calling prompt()')

  // Release disk sync gate; prompt() now proceeds and finishes.
  releaseSyncGate()
  const res1 = await sendPromise
  assert.equal(res1.ok, true, JSON.stringify(res1))
  assert.deepEqual(promptCalls, [{ sessionId: 'seg-1', requestId: 'req-barrier-1' }])
  assert.equal(syncCalls, 1)

  // Second send uses datasync -> throws ENOSYS -> transparently falls back to sync() without failing.
  const res2 = await host1.rt.channelCall('send', {
    sessionId: 'b1',
    text: 'hello datasync fallback',
    requestId: 'req-barrier-2',
    fresh: true,
  })
  assert.equal(res2.ok, true, JSON.stringify(res2))
  assert.equal(datasyncFallbacks, 1, 'second append should attempt datasync first')
  assert.equal(syncCalls, 2, 'ENOSYS from datasync must fall back to sync()')
  await host1.ctx.dispose()

  // Simulate restart with segment rotated past recent-6: both records must survive and deduplicate.
  const filler = Array.from({ length: 7 }, (_, i) => ({ sessionId: `seg-fill-${i}` }))
  const scanned = []
  const host2 = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-cur', segments: [{ sessionId: 'seg-1' }, ...filler] } },
    readSessionEvidence: async (sid) => {
      scanned.push(sid)
      return { status: 'ok', persisted: true, source: 'persisted', events: persistedBySession.get(sid) ?? [] }
    },
  })
  const hit1 = await host2.rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-cur',
    requestId: 'req-barrier-1',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(hit1.admitted, true)
  assert.equal(hit1.sessionId, 'seg-1')
  assert.ok(scanned.includes('seg-1'))

  const hit2 = await host2.rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-cur',
    requestId: 'req-barrier-2',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(hit2.admitted, true)
  assert.equal(hit2.sessionId, 'seg-1')
  await host2.ctx.dispose()
})

test('concurrent recordSendAttempt calls serialize in FIFO order and duplicate in-flight calls wait for disk sync', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-concurrent-adm-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const originalOpen = fsp.open
  let releaseFirst
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })
  let enteredFirst
  const firstEntered = new Promise((resolve) => { enteredFirst = resolve })
  let gated = false

  t.mock.method(fsp, 'open', async (targetPath, flags, mode) => {
    const fh = await originalOpen.call(fsp, targetPath, flags, mode)
    if (String(targetPath).endsWith('send-admissions.jsonl') && flags === 'a' && !gated) {
      gated = true
      const origSync = fh.sync.bind(fh)
      fh.sync = async () => {
        enteredFirst()
        await firstGate
        return origSync()
      }
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  const { ctx, rt } = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
  })

  // Kick off req-0 (paused at sync) and a duplicate concurrent call for req-0 while it is in flight.
  const p0 = rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-1', requestId: 'req-0' })
  await firstEntered
  let dupSettled = false
  const p0Dup = rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-1', requestId: 'req-0' }).then((v) => {
    dupSettled = true
    return v
  })

  // Queue 19 more concurrent distinct requests while req-0's write is still in flight.
  const rest = Array.from({ length: 19 }, (_, idx) =>
    rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-1', requestId: `req-${idx + 1}` }),
  )

  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(dupSettled, false, 'duplicate recordSendAttempt must wait until the in-flight disk sync finishes')

  releaseFirst()
  const results = await Promise.all([p0, p0Dup, ...rest])
  assert.ok(results.every(r => r === true), `all concurrent recordSendAttempt calls must resolve true: ${JSON.stringify(results)}`)

  const lines = readFileSync(join(home, 'send-admissions.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  assert.deepEqual(
    lines.map(entry => entry.r),
    Array.from({ length: 20 }, (_, i) => `req-${i}`),
    'concurrent appends must land cleanly in strict FIFO order without duplication or corruption',
  )
  await ctx.dispose()
})

test('send-admissions.jsonl compacts atomically past line threshold, drops expired retired entries, preserves recent/active entries, and recovers cleanly from a corrupt partial trailing line', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-compact-lines-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const filePath = join(home, 'send-admissions.jsonl')
  const now = Date.now()
  const oldTs = now - (10 * 24 * 3600_000) // 10 days old (> 7d)
  const seedLines = []
  // 2500 expired retired-session entries
  for (let i = 0; i < 2500; i += 1) {
    seedLines.push(JSON.stringify({ o: 'bot:b1', r: `expired-retired-${i}`, s: 'seg-retired', t: oldTs }))
  }
  // 1 expired entry on an ACTIVE session (should survive age expiry!)
  seedLines.push(JSON.stringify({ o: 'bot:b1', r: 'old-active-keep', s: 'seg-active', t: oldTs }))
  // 1600 fresh entries (total 4101 valid lines > 4000 threshold)
  for (let i = 0; i < 1600; i += 1) {
    seedLines.push(JSON.stringify({ o: 'bot:b1', r: `recent-${i}`, s: 'seg-recent', t: now - (1600 - i) }))
  }
  // Partial corrupt trailing line WITHOUT trailing newline (simulates crash mid-append)
  const rawSeed = `${seedLines.join('\n')}\n{"o":"bot:b1","r":"partial-crash`
  writeFileSync(filePath, rawSeed, 'utf8')

  const { ctx, rt, warnings } = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-active', segments: [{ sessionId: 'seg-recent' }, { sessionId: 'seg-retired' }] } },
  })

  // Load fails closed on the corrupt partial line without throwing.
  const scanned = []
  rt.readSessionEvidence = async (sid) => {
    scanned.push(sid)
    return { status: 'ok', persisted: true, source: 'persisted', events: [] }
  }
  const unseenCheck = await rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-active',
    requestId: 'never-seen-1',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(unseenCheck.admitted, false)
  assert.ok(scanned.length > 0, 'corrupt trailing line must fail closed to cold scan')
  assert.ok(warnings.length > 0, 'corrupt trailing line must emit a warning')

  // Next append isolates the corrupt trailing line with a leading newline, appends cleanly,
  // and triggers atomic compaction in the serialized write queue.
  const appended = await rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-active', requestId: 'req-post-crash' })
  assert.equal(appended, true)

  // No leftover temp files in home directory.
  const leftoverTmp = readdirSync(home).filter(name => name.endsWith('.tmp'))
  assert.deepEqual(leftoverTmp, [], 'atomic compaction must not leave temporary files behind')

  const compactedRaw = readFileSync(filePath, 'utf8')
  assert.ok(compactedRaw.endsWith('\n'), 'compacted file must end with newline')
  const compacted = compactedRaw.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(compacted.length, 1602, 'compacted file must drop 2500 expired retired entries and retain 1 active + 1600 recent + 1 new')
  const ids = new Set(compacted.map(e => e.r))
  assert.equal(ids.has('expired-retired-0'), false, 'expired retired entries must be pruned')
  assert.equal(ids.has('old-active-keep'), true, 'active-session entry must be preserved across age expiry')
  assert.equal(ids.has('recent-0'), true)
  assert.equal(ids.has('recent-1599'), true)
  assert.equal(ids.has('req-post-crash'), true, 'newly appended entry must survive partial-line recovery and compaction')
  await ctx.dispose()

  // Restart on the compacted clean file: index is now healthy so unseen freshAttempt skips cold scan,
  // while req-post-crash is known and triggers cold scan!
  const scannedAfterRestart = []
  const host2 = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-active', segments: [{ sessionId: 'seg-recent' }] } },
    readSessionEvidence: async (sid) => {
      scannedAfterRestart.push(sid)
      return { status: 'ok', persisted: true, source: 'persisted', events: [] }
    },
  })
  await host2.rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-active',
    requestId: 'brand-new-after-compact',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.deepEqual(scannedAfterRestart, [], 'clean compacted file must load healthy after restart')

  await host2.rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-active',
    requestId: 'req-post-crash',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.ok(scannedAfterRestart.includes('seg-active'), 'compacted recent entry must still trigger cold scan on restart')
  await host2.ctx.dispose()
})

test('send-admissions.jsonl compacts on byte threshold (>512 KiB) and caps recent entries to MAX_DURABLE_ADMISSIONS without re-compacting in a loop', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-compact-bytes-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const filePath = join(home, 'send-admissions.jsonl')
  const now = Date.now()
  // Write 2200 entries with ~280B each (~616 KiB > 512 KiB) so byte cap triggers even below 4000 lines.
  const pad = 'x'.repeat(200)
  const lines = Array.from({ length: 2200 }, (_, i) =>
    JSON.stringify({ o: 'bot:b1', r: `big-${i}-${pad}`, s: 'seg-1', t: now - (2200 - i) }),
  )
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
  assert.ok(statSync(filePath).size > 512 * 1024)

  const { ctx, rt } = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
  })

  await rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-1', requestId: 'req-after-big' })
  const sizeAfter = statSync(filePath).size
  assert.ok(sizeAfter <= 256 * 1024, `expected compacted size <= 256 KiB, got ${sizeAfter}`)
  const entries = readFileSync(filePath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(entries.at(-1).r, 'req-after-big', 'newest entry must be retained at tail')
  assert.ok(entries.length < 2200 && entries.length > 0)

  // Verify next small append grows by 1 line (does NOT re-compact every single append).
  const countBefore = entries.length
  await rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-1', requestId: 'req-steady-state' })
  const entriesAfter = readFileSync(filePath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(entriesAfter.length, countBefore + 1)
  await ctx.dispose()
})

test('oversized (>2 MiB) legacy send-admissions.jsonl loads bounded tail cleanly without corruption warning, fails closed to cold scan, resolves pre-tail entries on disk, and compacts on next append', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-legacy-giant-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const filePath = join(home, 'send-admissions.jsonl')
  const now = Date.now()
  const pad = 'y'.repeat(180)
  // ~10,000 lines * ~245 bytes ~= 2.45 MiB (> 2 MiB tail load cap)
  // Entry 0 lives on seg-ancient (beyond recent-6 window AND before the 2 MiB tail window!).
  const lines = Array.from({ length: 10_000 }, (_, i) =>
    JSON.stringify({ o: 'bot:b1', r: `legacy-${i}-${pad}`, s: i === 0 ? 'seg-ancient' : 'seg-1', t: now - (10_000 - i) }),
  )
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
  assert.ok(statSync(filePath).size > 2 * 1024 * 1024)

  const filler = Array.from({ length: 7 }, (_, i) => ({ sessionId: `seg-fill-${i}` }))
  const scanned = []
  const { ctx, rt, warnings } = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [{ sessionId: 'seg-ancient' }, ...filler] } },
    readSessionEvidence: async (sid) => {
      scanned.push(sid)
      if (sid === 'seg-ancient') {
        return {
          status: 'ok',
          persisted: true,
          source: 'persisted',
          events: [{ seq: 0, type: 'user/message', data: { source: { kind: 'user', rpcId: `legacy-0-${pad}` } } }],
        }
      }
      return { status: 'ok', persisted: true, source: 'persisted', events: [] }
    },
  })

  // Loading bounded tail skips the split head line cleanly (no false corruption warning),
  // AND marks completeness false so unseen freshAttempt fails closed instead of skipping cold scan.
  await rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-1',
    requestId: 'brand-new-unseen',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.deepEqual(warnings, [], 'bounded tail read must not misclassify seek-split head line as corruption')
  assert.ok(scanned.includes('seg-1'), 'truncated tail read is incomplete and must not skip cold scan')

  // Entry 0 (before the 2 MiB startup tail window AND on seg-ancient beyond recent-6) is STILL found
  // via the bounded on-disk journal scan!
  scanned.length = 0
  const oldHit = await rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-1',
    requestId: `legacy-0-${pad}`,
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(oldHit.admitted, true, 'pre-tail retained entry must still resolve via bounded disk scan')
  assert.equal(oldHit.sessionId, 'seg-ancient')
  assert.ok(scanned.includes('seg-ancient'))

  // A recent entry near the tail IS found and triggers cold scan.
  scanned.length = 0
  await rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-1',
    requestId: `legacy-9999-${pad}`,
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.ok(scanned.includes('seg-1'), 'recent entry in tail window must still be indexed')

  // Next append compacts the 2.45 MiB file down to <= 256 KiB.
  await rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-1', requestId: 'req-shrink-legacy' })
  assert.ok(statSync(filePath).size <= 256 * 1024)
  await ctx.dispose()
})

test('all 6 in-memory admission maps stay LRU-bounded under high churn while preserving recent/live idempotency', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-bounded-maps-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  // Create 320 bots (> MAX_ADMITTED_OWNERS = 256 and > MAX_ADMITTED_SESSIONS = 256).
  const bots = {}
  for (let i = 0; i < 320; i += 1) {
    bots[`bot-${i}`] = { id: `bot-${i}`, sessionId: `sid-${i}`, segments: [] }
  }
  const scanned = []
  const { ctx, rt } = makeHarness({
    home,
    bots,
    readSessionEvidence: async (sid) => {
      scanned.push(sid)
      return { status: 'ok', persisted: true, source: 'persisted', events: [] }
    },
  })

  // Keep bot-0's session live as an active session while marking bot-1..319 as cold/unowned in chatOwners
  // to verify live-session protection on sessionRpcDurability & admittedRpcIds!
  for (let i = 1; i < 320; i += 1) {
    rt.chatOwners.delete(`sid-${i}`)
    rt.pastOwners.set(`sid-${i}`, { botId: `bot-${i}` })
  }

  // Record unconfirmed (durable: false) send on live sid-0 first.
  rt.noteSendPrompted('sid-0', 'live-inflight-0')
  assert.equal(rt.isUserMessageDurable('sid-0', 'live-inflight-0'), false)

  // Churn 319 other owners/sessions across ALL 6 maps:
  // admittedRpcIds, admittedLogicalRpcIds, sessionRpcDurability, reissuedRpcIds, durableReissuedRpcIds, durableSendIndex.
  const recordPromises = []
  for (let i = 1; i < 320; i += 1) {
    const sid = `sid-${i}`
    const botId = `bot-${i}`
    rt.noteAdmittedRpc(sid, `adm-${i}`, { durable: true, userMessage: true })
    rt.noteReissuedPrompt(sid, `from-${i}`, `to-${i}`)
    recordPromises.push(rt.recordSendAttempt({
      ref: botId,
      sessionId: sid,
      requestId: `dur-${i}`,
      promptRequestId: `dur-alias-${i}`,
    }))
  }
  await Promise.all(recordPromises)

  // 1. Live session sid-0's unconfirmed durability entry was protected against cold-session churn!
  assert.equal(rt.isUserMessageDurable('sid-0', 'live-inflight-0'), false, 'live session durability tracking must survive cold session churn')

  // 2. Oldest cold owner (bot-1, evicted beyond MAX_ADMITTED_OWNERS=256) was evicted from volatile
  //    admittedLogicalRpcIds & reissuedRpcIds AND from in-memory durableReissuedRpcIds / durableSendIndex,
  //    while durable journal records still resolve cleanly on demand (forward & reverse) from disk.
  scanned.length = 0
  const evictedLogical = await rt.findAdmittedForSend({
    ref: 'bot-1',
    sessionId: 'sid-1',
    requestId: 'adm-1',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(evictedLogical.admitted, false, 'oldest owner beyond MAX_ADMITTED_OWNERS must be evicted from admittedLogicalRpcIds')
  assert.ok(scanned.includes('sid-1'), 'evicted durableSendIndex marks index incomplete so freshAttempt fails closed to cold scan')
  assert.deepEqual(rt.collectReissuedSourceIds('sid-1', 'to-1'), ['to-1'], 'oldest owner beyond MAX_ADMITTED_OWNERS must be evicted from volatile reissuedRpcIds')
  assert.deepEqual(rt.collectReissuedSourceIds('sid-1', 'dur-alias-1'), ['dur-alias-1', 'dur-1'], 'evicted durable alias must still resolve reverse lookup from retained journal')

  // 3. Most recent owner (bot-319) is retained in memory across ALL 6 maps!
  const recentLogical = await rt.findAdmittedForSend({
    ref: 'bot-319',
    sessionId: 'sid-319',
    requestId: 'adm-319',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(recentLogical.admitted, true, 'recent owner must remain in admittedLogicalRpcIds')
  assert.equal(recentLogical.userMessage, true)
  assert.deepEqual(rt.collectReissuedSourceIds('sid-319', 'to-319'), ['to-319', 'from-319'], 'recent owner must remain in reissuedRpcIds')
  assert.deepEqual(rt.collectReissuedSourceIds('sid-319', 'dur-alias-319'), ['dur-alias-319', 'dur-319'], 'recent owner must remain in durableReissuedRpcIds')

  scanned.length = 0
  await rt.findAdmittedForSend({
    ref: 'bot-319',
    sessionId: 'sid-319',
    requestId: 'dur-319',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.ok(scanned.includes('sid-319'), 'recent owner must remain in durableSendIndex and trigger cold scan')
  await ctx.dispose()
})

test('rt.onSessionReleased prunes per-session admission state while preserving owner-level idempotency across idle-unload, and cleans owner state on bot-deleted', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-session-released-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const bots = {
    b1: { id: 'b1', sessionId: 'sid-b1', segments: [] },
    b2: { id: 'b2', sessionId: 'sid-b2', segments: [] },
  }
  const { ctx, rt } = makeHarness({
    home,
    bots,
    withLifecycle: true,
  })

  // Populate orphan session (no logical owner) + owned sessions b1 & b2.
  rt.noteSendPrompted('orphan-sid', 'orphan-req-1')
  rt.noteReissuedPrompt('orphan-sid', 'orphan-from', 'orphan-to')
  assert.equal(rt.isUserMessageDurable('orphan-sid', 'orphan-req-1'), false)
  assert.deepEqual(rt.collectReissuedSourceIds('orphan-sid', 'orphan-to'), ['orphan-to', 'orphan-from'])

  rt.noteAdmittedRpc('sid-b1', 'b1-req-1', { durable: true, userMessage: true })
  await rt.recordSendAttempt({ ref: 'b1', sessionId: 'sid-b1', requestId: 'b1-dur-1', promptRequestId: 'b1-dur-alias-1' })

  rt.noteAdmittedRpc('sid-b2', 'b2-req-1', { durable: true, userMessage: true })
  rt.noteReissuedPrompt('sid-b2', 'b2-from', 'b2-to')
  await rt.recordSendAttempt({ ref: 'b2', sessionId: 'sid-b2', requestId: 'b2-dur-1', promptRequestId: 'b2-dur-alias-1' })

  // 1. idle-unload on orphan session clears its per-session durability & raw-sid reissued maps.
  assert.equal(rt.releaseSession('orphan-sid', { reason: 'idle-unload', force: true }), true)
  assert.equal(rt.isUserMessageDurable('orphan-sid', 'orphan-req-1'), true, 'released orphan session durability entry must be pruned')
  assert.deepEqual(rt.collectReissuedSourceIds('orphan-sid', 'orphan-to'), ['orphan-to'], 'released orphan raw-sid reissued entry must be pruned')

  // 2. idle-unload on active Bot b1 preserves owner-level admittedLogicalRpcIds, durableSendIndex, and durableReissuedRpcIds.
  assert.equal(rt.releaseSession('sid-b1', { reason: 'idle-unload', force: true }), true)
  const stillAdmitted = await rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'sid-b1',
    requestId: 'b1-req-1',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(stillAdmitted.admitted, true, 'idle-unload must preserve owner-level userMessage idempotency')
  assert.deepEqual(rt.collectReissuedSourceIds('sid-b1', 'b1-dur-alias-1'), ['b1-dur-alias-1', 'b1-dur-1'])

  // 3. bot-deleted prunes owner-level volatile admittedLogicalRpcIds, reissuedRpcIds,
  //    AND durableSendIndex / durableReissuedRpcIds memory for the deleted owner.
  assert.equal(rt.releaseSession('sid-b2', { reason: 'bot-deleted', force: true }), true)
  const afterDelete = await rt.findAdmittedForSend({
    ref: 'b2',
    sessionId: 'sid-b2',
    requestId: 'b2-req-1',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(afterDelete.admitted, false, 'bot-deleted must prune owner-level admittedLogicalRpcIds')
  assert.deepEqual(rt.collectReissuedSourceIds('sid-b2', 'b2-to'), ['b2-to'], 'bot-deleted must prune owner-level reissuedRpcIds')
  assert.deepEqual(rt.collectReissuedSourceIds('sid-b2', 'b2-dur-alias-1'), ['b2-dur-alias-1'], 'bot-deleted must prune owner-level durableReissuedRpcIds')

  // 4. Unawaited recordSendAttempt right before ctx.dispose() still drains durably to disk.
  rt.recordSendAttempt({ ref: 'b1', sessionId: 'sid-b1', requestId: 'req-drain-on-dispose' })
  await ctx.dispose()
  assert.equal(existsSync(join(home, 'send-admissions.jsonl')), true)
  const persisted = readFileSync(join(home, 'send-admissions.jsonl'), 'utf8')
  assert.match(persisted, /req-drain-on-dispose/, 'ctx.dispose() must drain queued recordSendAttempt writes to disk')
})

test('index eviction boundary never skips cold scan or inspectBurnedPrompt and resolves older retained segments beyond recent-6', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-evict-boundary-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const filePath = join(home, 'send-admissions.jsonl')
  const now = Date.now()
  // Seed 4,005 entries (> MAX_DURABLE_SEND_INDEX_ENTRIES = 4000) so the earliest entries are evicted from
  // in-memory durableSendIndex upon load while still retained in send-admissions.jsonl:
  // - req-part-a: on part-A (within recent-6 scan window)
  // - req-ancient: on part-ancient (outside recent-6 scan window, only discoverable via retained journal)
  // - req-burned: burned pre-user/message on part-B (cold)
  const seedLines = [
    JSON.stringify({ o: 'bot:b1', r: 'req-ancient', s: 'part-ancient', t: now - 5000 }),
    JSON.stringify({ o: 'bot:b1', r: 'req-part-a', s: 'part-A', t: now - 4999 }),
    JSON.stringify({ o: 'bot:b1', r: 'req-burned', s: 'part-B', t: now - 4998 }),
  ]
  for (let i = 0; i < 4005; i += 1) {
    seedLines.push(JSON.stringify({ o: 'bot:b1', r: `later-${i}`, s: 'part-B', t: now - 4005 + i }))
  }
  writeFileSync(filePath, `${seedLines.join('\n')}\n`, 'utf8')

  const filler = Array.from({ length: 7 }, (_, i) => ({ sessionId: `part-fill-${i}` }))
  const promptCalls = []
  const scanned = []
  const persistedBySession = new Map([
    ['part-ancient', [{ seq: 0, type: 'user/message', data: { source: { kind: 'user', rpcId: 'req-ancient' } } }]],
    ['part-A', [{ seq: 0, type: 'user/message', data: { source: { kind: 'user', rpcId: 'req-part-a' } } }]],
    ['part-B', [
      {
        seq: 0,
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'msg-burned', source: { kind: 'user', rpcId: 'req-burned' } }] },
      },
      {
        seq: 1,
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
      },
      {
        seq: 2,
        type: 'turn/end',
        data: { reason: { kind: 'error', error: { code: 'PROVIDER', message: 'boom' } } },
      },
    ]],
  ])

  const { ctx, rt } = makeHarness({
    home,
    bots: {
      b1: {
        id: 'b1',
        sessionId: 'part-B',
        // part-ancient is 8 segments back (outside recent-6); part-A is the most recent retired segment.
        segments: [{ sessionId: 'part-ancient' }, ...filler, { sessionId: 'part-A' }],
      },
    },
    withChannel: true,
    readSessionEvidence: async (sid) => {
      scanned.push(sid)
      return { status: 'ok', persisted: true, source: 'persisted', events: persistedBySession.get(sid) ?? [] }
    },
    onPrompt: async (req) => {
      promptCalls.push(req)
      return { accepted: true }
    },
  })

  // 1. Replay req-part-a with fresh:true across the eviction boundary -> MUST NOT duplicate send!
  const replayPartA = await rt.channelCall('send', {
    sessionId: 'b1',
    text: 'replay part A',
    requestId: 'req-part-a',
    fresh: true,
  })
  assert.equal(replayPartA.ok, true, JSON.stringify(replayPartA))
  assert.deepEqual(promptCalls, [], 'replaying evicted fresh:true send on part-A must deduplicate without calling prompt()')
  assert.ok(scanned.includes('part-A'))

  // 2. Replay req-ancient (evicted from memory AND on part-ancient outside recent-6 window!)
  //    MUST discover part-ancient via bounded disk scan and deduplicate!
  scanned.length = 0
  const replayAncient = await rt.channelCall('send', {
    sessionId: 'b1',
    text: 'replay ancient',
    requestId: 'req-ancient',
    fresh: true,
  })
  assert.equal(replayAncient.ok, true, JSON.stringify(replayAncient))
  assert.deepEqual(promptCalls, [], 'replaying evicted fresh:true send beyond recent-6 must deduplicate via retained journal scan')
  assert.ok(scanned.includes('part-ancient'))

  // 3. inspectBurnedPrompt on evicted req-burned with freshAttempt:true MUST NOT take the negative shortcut!
  scanned.length = 0
  const burned = await rt.inspectBurnedPrompt('part-B', 'req-burned', {
    checkCold: true,
    freshAttempt: true,
    ref: 'b1',
  })
  assert.equal(burned.burned, true, 'inspectBurnedPrompt must not skip cold check when durableSendIndex is incomplete')
  assert.ok(scanned.includes('part-B'))
  await ctx.dispose()
})

test('onBeforeLockRelease holds the team lock until in-flight compaction/appends drain and rejects new writes once shutdown starts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-shutdown-lock-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const filePath = join(home, 'send-admissions.jsonl')
  const now = Date.now()
  const seedLines = Array.from({ length: 4005 }, (_, i) =>
    JSON.stringify({ o: 'bot:b1', r: `seed-${i}`, s: 'seg-1', t: now - (4005 - i) }),
  )
  writeFileSync(filePath, `${seedLines.join('\n')}\n`, 'utf8')

  const originalOpen = fsp.open
  let enteredCompactSync
  const compactSyncEntered = new Promise((resolve) => { enteredCompactSync = resolve })
  let releaseCompactSync
  const compactSyncGate = new Promise((resolve) => { releaseCompactSync = resolve })
  let gatedCompact = false

  t.mock.method(fsp, 'open', async (targetPath, flags, mode) => {
    const fh = await originalOpen.call(fsp, targetPath, flags, mode)
    if (String(targetPath).endsWith('.tmp') && flags === 'wx' && !gatedCompact) {
      gatedCompact = true
      const origSync = fh.sync.bind(fh)
      fh.sync = async () => {
        enteredCompactSync()
        await compactSyncGate
        return origSync()
      }
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  // Faithful store.js shutdown lifecycle: `stopped` flips true before hooks run,
  // while `lockReleased` flips true ONLY AFTER all onBeforeLockRelease hooks settle.
  const beforeLockReleaseHooks = new Set()
  let stopped = false
  let lockReleased = false
  const activeLease = Object.freeze({ epoch: 1, serial: 1, access: 'locked' })

  const { ctx, rt } = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
    onBeforeLockRelease: (hook) => {
      beforeLockReleaseHooks.add(hook)
      return () => beforeLockReleaseHooks.delete(hook)
    },
    teamWriteLease: ({ allowDisposing = false } = {}) => {
      if (lockReleased || (!allowDisposing && stopped)) return undefined
      return activeLease
    },
    assertTeamWriteLease: (lease, _context, { allowDisposing = false } = {}) => {
      if (lockReleased || (!allowDisposing && stopped) || lease !== activeLease) {
        throw Object.assign(new Error('ds-bot lost the state lock'), { code: 'ELOCKLOST' })
      }
    },
  })

  // Trigger append + compaction (>4000 lines); compaction pauses inside temp-file sync.
  const triggerPromise = rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-1', requestId: 'req-triggers-compact' })
  await compactSyncEntered

  // Begin store.js shutdown while compaction is mid-sync.
  stopped = true
  const shutdownLockPromise = Promise.allSettled([...beforeLockReleaseHooks].map(h => h())).finally(() => {
    lockReleased = true
  })

  // Give microtasks/timers a chance to run: lock MUST remain held while compaction is still syncing!
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(lockReleased, false, 'team lock must NOT be released while compaction is still in flight')

  // New admission writes must be refused immediately once shutdown begins.
  const rejectedWrite = await rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-1', requestId: 'req-after-shutdown' })
  assert.equal(rejectedWrite, false, 'recordSendAttempt must reject new writes once shutdown begins')

  // Release temp-file sync gate: compaction completes under the held lock, THEN lock releases!
  releaseCompactSync()
  await shutdownLockPromise
  assert.equal(lockReleased, true, 'team lock must release once compaction drain completes')
  assert.equal(await triggerPromise, true)

  const persisted = readFileSync(filePath, 'utf8')
  assert.match(persisted, /req-triggers-compact/)
  assert.doesNotMatch(persisted, /req-after-shutdown/)
  assert.deepEqual(readdirSync(home).filter(name => name.endsWith('.tmp')), [])
  await ctx.dispose()
})

test('fenced compactor aborts before replacing journal if team write lease is lost, preserving Host B admissions', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-fenced-compact-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const filePath = join(home, 'send-admissions.jsonl')
  const now = Date.now()
  const seedLines = Array.from({ length: 4005 }, (_, i) =>
    JSON.stringify({ o: 'bot:b1', r: `seed-${i}`, s: 'seg-1', t: now - (4005 - i) }),
  )
  writeFileSync(filePath, `${seedLines.join('\n')}\n`, 'utf8')

  const originalOpen = fsp.open
  let enteredCompactSync
  const compactSyncEntered = new Promise((resolve) => { enteredCompactSync = resolve })
  let releaseCompactSync
  const compactSyncGate = new Promise((resolve) => { releaseCompactSync = resolve })
  let gatedCompact = false

  t.mock.method(fsp, 'open', async (targetPath, flags, mode) => {
    const fh = await originalOpen.call(fsp, targetPath, flags, mode)
    if (String(targetPath).endsWith('.tmp') && flags === 'wx' && !gatedCompact) {
      gatedCompact = true
      const origSync = fh.sync.bind(fh)
      fh.sync = async () => {
        enteredCompactSync()
        await compactSyncGate
        return origSync()
      }
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  let ownsLock = true
  const leaseA = Object.freeze({ epoch: 1, serial: 1, access: 'locked' })
  const { ctx, rt, warnings } = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
    teamWriteLease: () => (ownsLock ? leaseA : undefined),
    assertTeamWriteLease: (lease) => {
      if (!ownsLock || lease !== leaseA) {
        throw Object.assign(new Error('ds-bot lost the state lock to another dsh'), { code: 'ELOCKLOST' })
      }
    },
  })

  const triggerPromise = rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-1', requestId: 'req-host-a' })
  await compactSyncEntered

  // Simulate Host B taking over the lock and appending a brand-new admission while Host A is paused!
  ownsLock = false
  const hostBRecord = `${JSON.stringify({ o: 'bot:b1', r: 'req-host-b-takeover', s: 'seg-2', t: Date.now() })}\n`
  await fsp.appendFile(filePath, hostBRecord, 'utf8')

  // Resume Host A's stale compactor: lease fence must abort BEFORE replaceFile()!
  releaseCompactSync()
  assert.equal(await triggerPromise, true, 'initial append before lock loss succeeded')

  // Host B's appended record must remain intact and no temp file may be left behind.
  const finalRaw = readFileSync(filePath, 'utf8')
  assert.match(finalRaw, /req-host-b-takeover/, 'stale compactor must NEVER overwrite admissions appended by new lock holder')
  assert.deepEqual(readdirSync(home).filter(name => name.endsWith('.tmp')), [], 'aborted compactor must unlink its temp file')
  assert.ok(warnings.some(args => String(args.join(' ')).includes('lost the state lock')), 'fenced compaction abort should log warning')
  await ctx.dispose()
})

test('restart with more than MAX_DURABLE_REISSUED_PER_OWNER (256) aliases still resolves the oldest retained alias forward and reverse without duplicating sends', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-alias-evict-restart-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  // Host 1 records 265 burned-prompt reissues (> MAX_DURABLE_REISSUED_PER_OWNER = 256) on one Bot.
  // All 265 records easily fit in send-admissions.jsonl (~30 KiB, < 2000 entries).
  const host1 = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
  })
  const writes = []
  for (let i = 0; i < 265; i += 1) {
    writes.push(host1.rt.recordSendAttempt({
      ref: 'b1',
      sessionId: 'seg-1',
      requestId: `orig-${i}`,
      promptRequestId: `reissued-${i}`,
    }))
  }
  const results = await Promise.all(writes)
  assert.ok(results.every(r => r === true))
  await host1.ctx.dispose()

  // Simulate Host 2 restart where orig-0 was burned on seg-1 and its replacement reissued-0 landed as user/message.
  const promptCalls = []
  const scanned = []
  const persistedEvents = [
    {
      seq: 0,
      type: 'agent/inbox/spliced',
      data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm0', source: { kind: 'user', rpcId: 'orig-0' } }] },
    },
    {
      seq: 1,
      type: 'agent/inbox/spliced',
      data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
    },
    {
      seq: 2,
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'PROVIDER', message: 'burned' } } },
    },
    {
      seq: 3,
      type: 'user/message',
      data: { id: 'u0', source: { kind: 'user', rpcId: 'reissued-0' } },
    },
  ]

  const host2 = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
    withChannel: true,
    readSessionEvidence: async (sid) => {
      scanned.push(sid)
      return { status: 'ok', persisted: true, source: 'persisted', events: sid === 'seg-1' ? persistedEvents : [] }
    },
    onPrompt: async (req) => {
      promptCalls.push(req)
      return { accepted: true }
    },
  })

  // 1. Retrying the oldest original ID (orig-0, evicted from in-memory durableReissuedRpcIds on load!)
  //    MUST resolve orig-0 -> reissued-0 from the retained journal and deduplicate without minting a 3rd ID!
  const retryRes = await host2.rt.channelCall('send', {
    sessionId: 'b1',
    text: 'retry oldest burned prompt',
    requestId: 'orig-0',
    fresh: false,
  })
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes))
  assert.deepEqual(promptCalls, [], 'retrying evicted oldest alias after restart must NOT issue a duplicate prompt')

  // Also verify direct findAdmittedForSend returns the resolved replacement requestId.
  const hit = await host2.rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-1',
    requestId: 'orig-0',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(hit.admitted, true)
  assert.equal(hit.requestId, 'reissued-0')
  assert.equal(hit.sessionId, 'seg-1')

  // 2. Reverse lookup collectReissuedSourceIds stays consistent with retained mappings!
  assert.deepEqual(
    host2.rt.collectReissuedSourceIds('seg-1', 'reissued-0'),
    ['reissued-0', 'orig-0'],
    'reverse alias lookup must also resolve evicted retained mapping from journal',
  )

  // 3. Brand-new unseen freshAttempt still skips cold scan when durableSendIndex itself is complete (530 < 2000).
  scanned.length = 0
  const unseen = await host2.rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-1',
    requestId: 'brand-new-after-265-aliases',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(unseen.admitted, false)
  assert.deepEqual(scanned, [], 'unseen freshAttempt should still skip cold scan when durableSendIndex is complete')
  await host2.ctx.dispose()
})

test('concurrent duplicate recordSendAttempt returns consistent flush status on corrupt prior journal, and >2 MiB newline-less tail skips compaction without clobbering', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-edge-journal-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  // Part 1: Prior corrupt partial line -> durableSendIndexHealthy is false, yet concurrent duplicates
  // of a new record must BOTH resolve to the actual disk flush result (true).
  const filePath = join(home, 'send-admissions.jsonl')
  writeFileSync(filePath, '{"o":"bot:b1","r":"partial-corrupt', 'utf8')
  const h1 = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
  })
  const [r1, r2] = await Promise.all([
    h1.rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-1', requestId: 'dup-after-corrupt' }),
    h1.rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-1', requestId: 'dup-after-corrupt' }),
  ])
  assert.equal(r1, true)
  assert.equal(r2, true, 'concurrent duplicate recordSendAttempt must match primary batch flush outcome')
  await h1.ctx.dispose()

  // Part 2: >2 MiB file whose final 2 MiB contain NO newline delimiter -> compaction must abort
  // and preserve the original file instead of overwriting it with 0 bytes.
  const home2 = mkdtempSync(join(tmpdir(), 'dsb-no-newline-tail-'))
  t.after(() => rmSync(home2, { recursive: true, force: true }))
  const filePath2 = join(home2, 'send-admissions.jsonl')
  const validHeader = `${JSON.stringify({ o: 'bot:b1', r: 'keep-me', s: 'seg-1', t: Date.now() })}\n`
  const giantNoNewline = 'z'.repeat((2 * 1024 * 1024) + 1024)
  writeFileSync(filePath2, `${validHeader}${giantNoNewline}`, 'utf8')
  const sizeBefore = statSync(filePath2).size

  const h2 = makeHarness({
    home: home2,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
  })
  const scanned2 = []
  h2.rt.readSessionEvidence = async (sid) => {
    scanned2.push(sid)
    return { status: 'ok', persisted: true, source: 'persisted', events: [] }
  }
  await h2.rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-1',
    requestId: 'probe-no-newline',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.ok(scanned2.includes('seg-1'), '2 MiB newline-less tail must fail closed to cold scan')
  assert.ok(h2.warnings.length > 0, '2 MiB newline-less tail must emit corruption warning')
  assert.equal(statSync(filePath2).size, sizeBefore, 'reading 2 MiB newline-less tail must preserve file intact')
  await h2.ctx.dispose()
})

test('sendUser aborts before prompt() when shutdown, lease loss, or reissue disk write prevents recording the send attempt, while allowing intentional journal bypasses', async (t) => {
  // 1. In-flight burned DM reissue reaches recordSendAttempt AFTER onBeforeLockRelease starts shutdown:
  //    MUST reject pre-dispatch with bot/unavailable (original requestId) and NEVER call prompt().
  const home1 = mkdtempSync(join(tmpdir(), 'dsb-reissue-shutdown-'))
  t.after(() => rmSync(home1, { recursive: true, force: true }))

  const beforeLockReleaseHooks = new Set()
  const promptCalls1 = []
  let releaseCapGate
  const capGate = new Promise((resolve) => { releaseCapGate = resolve })
  let enteredCapGate
  const capGateEntered = new Promise((resolve) => { enteredCapGate = resolve })
  const burnedEvents = [
    {
      seq: 0,
      type: 'agent/inbox/spliced',
      data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm-shut', source: { kind: 'user', rpcId: 'req-burned-shut' } }] },
    },
    {
      seq: 1,
      type: 'agent/inbox/spliced',
      data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
    },
    {
      seq: 2,
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'PROVIDER', message: 'burned before shutdown' } } },
    },
  ]

  const h1 = makeHarness({
    home: home1,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
    withChannel: true,
    onBeforeLockRelease: (hook) => {
      beforeLockReleaseHooks.add(hook)
      return () => beforeLockReleaseHooks.delete(hook)
    },
    readSessionEvidence: async () => ({ status: 'ok', persisted: true, source: 'persisted', events: burnedEvents }),
    onPrompt: async (req) => {
      promptCalls1.push(req)
      return { accepted: true }
    },
  })
  h1.rt.ensureCapabilities = async () => {
    enteredCapGate()
    await capGate
  }

  const inflightReissue = h1.rt.channelCall('send', {
    sessionId: 'b1',
    text: 'retry during shutdown',
    requestId: 'req-burned-shut',
    fresh: false,
  })
  await capGateEntered
  // Shutdown begins while the send is already past the HTTP write gate.
  await Promise.allSettled([...beforeLockReleaseHooks].map(h => h()))
  releaseCapGate()

  const shutRes = await inflightReissue
  assert.equal(shutRes.ok, false, 'reissued send during shutdown must not succeed')
  assert.equal(shutRes.error.code, 'bot/unavailable')
  assert.equal(shutRes.error.details.requestId, 'req-burned-shut', 'caller must receive original requestId for safe retry')
  assert.deepEqual(promptCalls1, [], 'sendUser must NEVER dispatch an unrecorded replacement prompt during shutdown')
  await h1.ctx.dispose()

  // 2. Write lease loss mid-flight rejects before prompt() as well.
  const home2 = mkdtempSync(join(tmpdir(), 'dsb-lease-reject-'))
  t.after(() => rmSync(home2, { recursive: true, force: true }))
  const promptCalls2 = []
  let hasLease = true
  const leaseObj = Object.freeze({ epoch: 1, serial: 1, access: 'locked' })
  const h2 = makeHarness({
    home: home2,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
    withChannel: true,
    teamWriteLease: () => (hasLease ? leaseObj : undefined),
    assertTeamWriteLease: (lease) => {
      if (!hasLease || lease !== leaseObj) throw Object.assign(new Error('lost state lock'), { code: 'ELOCKLOST' })
    },
    onPrompt: async (req) => {
      promptCalls2.push(req)
      return { accepted: true }
    },
  })
  h2.rt.ensureCapabilities = async () => { hasLease = false }

  const leaseRes = await h2.rt.channelCall('send', {
    sessionId: 'b1',
    text: 'send during lease loss',
    requestId: 'req-lease-lost',
    fresh: true,
  })
  assert.equal(leaseRes.ok, false)
  assert.equal(leaseRes.error.code, 'bot/unavailable')
  assert.equal(leaseRes.error.details.requestId, 'req-lease-lost')
  assert.deepEqual(promptCalls2, [], 'sendUser must not dispatch prompt after losing write lease')
  await h2.ctx.dispose()

  // 3. Disk I/O failure on a reissued burned prompt aborts pre-dispatch instead of sending an unlinked UUID.
  const home3 = mkdtempSync(join(tmpdir(), 'dsb-reissue-iofail-'))
  t.after(() => rmSync(home3, { recursive: true, force: true }))
  const promptCalls3 = []
  const originalOpen = fsp.open
  t.mock.method(fsp, 'open', async (targetPath, flags, mode) => {
    if (String(targetPath).endsWith('send-admissions.jsonl') && flags === 'a') {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    return originalOpen.call(fsp, targetPath, flags, mode)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  const h3 = makeHarness({
    home: home3,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
    withChannel: true,
    readSessionEvidence: async () => ({ status: 'ok', persisted: true, source: 'persisted', events: burnedEvents }),
    onPrompt: async (req) => {
      promptCalls3.push(req)
      return { accepted: true }
    },
  })
  const ioFailRes = await h3.rt.channelCall('send', {
    sessionId: 'b1',
    text: 'retry burned with ENOSPC',
    requestId: 'req-burned-shut',
    fresh: false,
  })
  assert.equal(ioFailRes.ok, false)
  assert.equal(ioFailRes.error.code, 'bot/unavailable')
  assert.equal(ioFailRes.error.details.requestId, 'req-burned-shut')
  assert.deepEqual(promptCalls3, [], 'reissued prompt must not dispatch when alias write fails on disk')
  await h3.ctx.dispose()

  // 4. Intentional journal bypasses (ephemeral host without rt.home, or unowned orphan session) still dispatch.
  const promptCalls4 = []
  const h4 = makeHarness({
    home: undefined,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
    withChannel: true,
    onPrompt: async (req) => {
      promptCalls4.push(req)
      return { accepted: true }
    },
  })
  const bypassRes = await h4.rt.channelCall('send', {
    sessionId: 'b1',
    text: 'ephemeral host send',
    requestId: 'req-ephemeral-1',
    fresh: true,
  })
  assert.equal(bypassRes.ok, true, JSON.stringify(bypassRes))
  assert.deepEqual(promptCalls4.map(p => p.requestId), ['req-ephemeral-1'])
  await h4.ctx.dispose()
})

test('after compaction drops historical records, new sends do not re-read send-admissions.jsonl while keeping conservative cold transcript scans until memory evicts a disk entry', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-compact-no-rescan-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const filePath = join(home, 'send-admissions.jsonl')
  const now = Date.now()
  const oldTs = now - (10 * 24 * 3600_000)
  const seedLines = []
  // 2500 expired retired-session records (including an expired alias) -> dropped by compaction.
  seedLines.push(JSON.stringify({ o: 'bot:b1', r: 'expired-alias-orig', s: 'seg-retired', a: 'expired-alias-new', t: oldTs }))
  for (let i = 0; i < 2500; i += 1) {
    seedLines.push(JSON.stringify({ o: 'bot:b1', r: `expired-${i}`, s: 'seg-retired', t: oldTs }))
  }
  // 1 active-session old record that compaction RETAINS even though it predates the 1600 fresh rows.
  seedLines.push(JSON.stringify({ o: 'bot:b1', r: 'old-active-keep', s: 'seg-active', t: oldTs }))
  // 1600 fresh records (total > 4000 compaction threshold, all retained entries fit within 2000 cap).
  for (let i = 0; i < 1600; i += 1) {
    seedLines.push(JSON.stringify({ o: 'bot:b1', r: `recent-${i}`, s: 'seg-recent', t: now - (1600 - i) }))
  }
  writeFileSync(filePath, `${seedLines.join('\n')}\n`, 'utf8')

  const originalOpen = fsp.open
  let journalReadOpens = 0
  t.mock.method(fsp, 'open', async (targetPath, flags, mode) => {
    if (String(targetPath).endsWith('send-admissions.jsonl') && flags === 'r') {
      journalReadOpens += 1
    }
    return originalOpen.call(fsp, targetPath, flags, mode)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  const coldReads = []
  const persistedBySession = new Map([
    ['seg-active', [{ seq: 0, type: 'user/message', data: { source: { kind: 'user', rpcId: 'old-active-keep' } } }]],
  ])
  const { ctx, rt } = makeHarness({
    home,
    bots: {
      b1: {
        id: 'b1',
        sessionId: 'seg-active',
        segments: [{ sessionId: 'seg-retired' }, { sessionId: 'seg-recent' }],
      },
    },
    withChannel: true,
    readSessionEvidence: async (sid) => {
      coldReads.push(sid)
      return { status: 'ok', persisted: true, source: 'persisted', events: persistedBySession.get(sid) ?? [] }
    },
    onPrompt: async ({ sessionId, requestId }) => {
      const list = persistedBySession.get(sessionId) ?? []
      list.push({ seq: list.length, type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } })
      persistedBySession.set(sessionId, list)
      return { accepted: true }
    },
  })

  // Trigger append + atomic compaction (drops 2501 expired entries; keeps 1602 entries, all covered in RAM).
  const compactTrigger = await rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-active', requestId: 'req-trigger-compact' })
  assert.equal(compactTrigger, true)

  // Reset counters after compaction finishes.
  journalReadOpens = 0
  coldReads.length = 0

  // 1. New fresh:true DMs through channelCall('send') perform BOTH admission lookups and
  //    resolveReissuedRpcId WITHOUT rereading send-admissions.jsonl from disk, while STILL
  //    performing conservative cold transcript scans because compaction dropped history!
  const send1 = await rt.channelCall('send', {
    sessionId: 'b1',
    text: 'post-compact dm 1',
    requestId: 'req-post-compact-1',
    fresh: true,
  })
  const send2 = await rt.channelCall('send', {
    sessionId: 'b1',
    text: 'post-compact dm 2',
    requestId: 'req-post-compact-2',
    fresh: true,
  })
  assert.equal(send1.ok, true, JSON.stringify(send1))
  assert.equal(send2.ok, true, JSON.stringify(send2))
  assert.equal(journalReadOpens, 0, 'new sends after compaction must NOT re-read send-admissions.jsonl when memory covers all retained rows')
  assert.ok(coldReads.includes('seg-active'), 'compaction dropping historical entries must keep conservative cold transcript scans enabled')

  // 2. Active entry retained across compaction (`old-active-keep`) resolves directly from memory with 0 disk journal scans.
  coldReads.length = 0
  const retainedHit = await rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-active',
    requestId: 'old-active-keep',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(retainedHit.admitted, true)
  assert.equal(retainedHit.sessionId, 'seg-active')
  assert.equal(journalReadOpens, 0, 'retained post-compaction record must resolve without scanning disk journal')

  // 3. Also test compaction to the full 2,000-entry recent cap (all non-expired):
  //    sending multiple new DMs immediately after a 2,000-entry compaction must STILL perform
  //    0 disk journal reads (memory cap covers the full compaction cycle up to 4,000 lines).
  const homeFull = mkdtempSync(join(tmpdir(), 'dsb-compact-full-2000-'))
  t.after(() => rmSync(homeFull, { recursive: true, force: true }))
  const fullPath = join(homeFull, 'send-admissions.jsonl')
  const recent4005 = Array.from({ length: 4005 }, (_, i) =>
    JSON.stringify({ o: 'bot:b1', r: `fresh-rec-${i}`, s: 'seg-active', t: now - (4005 - i) }),
  )
  writeFileSync(fullPath, `${recent4005.join('\n')}\n`, 'utf8')
  const fullColdReads = []
  const fullHost = makeHarness({
    home: homeFull,
    bots: { b1: { id: 'b1', sessionId: 'seg-active', segments: [] } },
    withChannel: true,
    readSessionEvidence: async (sid) => {
      fullColdReads.push(sid)
      return { status: 'ok', persisted: true, source: 'persisted', events: [] }
    },
    onPrompt: async () => ({ accepted: true }),
  })
  assert.equal(await fullHost.rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-active', requestId: 'req-compact-2000' }), true)
  const compacted2000 = readFileSync(fullPath, 'utf8').trim().split('\n')
  assert.equal(compacted2000.length, 2000, 'compaction keeps latest 2,000 non-expired entries')

  journalReadOpens = 0
  fullColdReads.length = 0
  for (let i = 0; i < 3; i += 1) {
    const res = await fullHost.rt.channelCall('send', {
      sessionId: 'b1',
      text: `after full 2000 compact ${i}`,
      requestId: `req-after-2000-${i}`,
      fresh: true,
    })
    assert.equal(res.ok, true, JSON.stringify(res))
  }
  assert.equal(journalReadOpens, 0, 'multiple new DMs after a full 2,000-entry compaction must perform 0 journal reads')
  assert.ok(fullColdReads.includes('seg-active'), 'conservative cold transcript scan remains active after dropping historical records')
  await fullHost.ctx.dispose()

  // 4. Once subsequent appends push past the in-memory cap (e.g. >256 owners evicted before compaction),
  //    memory no longer covers disk and disk journal scanning re-enables for evicted lookups.
  const botsMany = {}
  for (let i = 0; i < 270; i += 1) {
    botsMany[`m-${i}`] = { id: `m-${i}`, sessionId: `ms-${i}`, segments: [] }
  }
  const homeEvict = mkdtempSync(join(tmpdir(), 'dsb-post-compact-evict-'))
  t.after(() => rmSync(homeEvict, { recursive: true, force: true }))
  const hEvict = makeHarness({
    home: homeEvict,
    bots: botsMany,
    readSessionEvidence: async () => ({ status: 'ok', persisted: true, source: 'persisted', events: [] }),
  })
  await Promise.all(Array.from({ length: 270 }, (_, i) =>
    hEvict.rt.recordSendAttempt({ ref: `m-${i}`, sessionId: `ms-${i}`, requestId: `m-req-${i}` }),
  ))
  journalReadOpens = 0
  await hEvict.rt.findAdmittedForSend({
    ref: 'm-0',
    sessionId: 'ms-0',
    requestId: 'm-req-0',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.ok(journalReadOpens >= 1, 'once in-memory owner eviction drops a disk-retained row, disk journal scan must re-enable')
  await hEvict.ctx.dispose()
  await ctx.dispose()
})
