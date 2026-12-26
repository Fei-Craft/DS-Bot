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
    readOnly: () => undefined,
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

test('oversized (>2 MiB) legacy send-admissions.jsonl loads bounded tail cleanly without corrupting health and compacts on next append', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-legacy-giant-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const filePath = join(home, 'send-admissions.jsonl')
  const now = Date.now()
  const pad = 'y'.repeat(180)
  // ~10,000 lines * ~245 bytes ~= 2.45 MiB (> 2 MiB tail load cap)
  const lines = Array.from({ length: 10_000 }, (_, i) =>
    JSON.stringify({ o: 'bot:b1', r: `legacy-${i}-${pad}`, s: 'seg-1', t: now - (10_000 - i) }),
  )
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
  assert.ok(statSync(filePath).size > 2 * 1024 * 1024)

  const scanned = []
  const { ctx, rt, warnings } = makeHarness({
    home,
    bots: { b1: { id: 'b1', sessionId: 'seg-1', segments: [] } },
    readSessionEvidence: async (sid) => {
      scanned.push(sid)
      return { status: 'ok', persisted: true, source: 'persisted', events: [] }
    },
  })

  // Loading bounded tail skips the split head line cleanly (no false corruption warning).
  await rt.findAdmittedForSend({
    ref: 'b1',
    sessionId: 'seg-1',
    requestId: 'brand-new-unseen',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.deepEqual(warnings, [], 'bounded tail read must not misclassify seek-split head line as corruption')
  assert.deepEqual(scanned, [], 'bounded tail read must stay healthy for unseen fresh sends')

  // A recent entry near the tail IS found and triggers cold scan.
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

  // 2. Oldest cold owner (bot-1, evicted beyond MAX_ADMITTED_OWNERS=256) was evicted from admittedLogicalRpcIds,
  //    reissuedRpcIds, durableReissuedRpcIds, and durableSendIndex.
  scanned.length = 0
  const evictedLogical = await rt.findAdmittedForSend({
    ref: 'bot-1',
    sessionId: 'sid-1',
    requestId: 'adm-1',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(evictedLogical.admitted, false, 'oldest owner beyond MAX_ADMITTED_OWNERS must be evicted from admittedLogicalRpcIds')
  assert.deepEqual(rt.collectReissuedSourceIds('sid-1', 'to-1'), ['to-1'], 'oldest owner beyond MAX_ADMITTED_OWNERS must be evicted from reissuedRpcIds')
  assert.deepEqual(rt.collectReissuedSourceIds('sid-1', 'dur-alias-1'), ['dur-alias-1'], 'oldest owner beyond MAX_ADMITTED_OWNERS must be evicted from durableReissuedRpcIds')

  // 3. Most recent owner (bot-319) is retained across ALL 6 maps!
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

  // 3. bot-deleted prunes owner-level volatile admittedLogicalRpcIds & reissuedRpcIds too.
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

  // 4. Unawaited recordSendAttempt right before ctx.dispose() still drains durably to disk.
  rt.recordSendAttempt({ ref: 'b1', sessionId: 'sid-b1', requestId: 'req-drain-on-dispose' })
  await ctx.dispose()
  assert.equal(existsSync(join(home, 'send-admissions.jsonl')), true)
  const persisted = readFileSync(join(home, 'send-admissions.jsonl'), 'utf8')
  assert.match(persisted, /req-drain-on-dispose/, 'ctx.dispose() must drain queued recordSendAttempt writes to disk')
})
