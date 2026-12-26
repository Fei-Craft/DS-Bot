// Retired per-Bot background task sub-sessions and live foreground handoff (#2808).
//
// DS Bot returns to the #783 principle: every Bot has one continuous conversation,
// slow shell commands continue as DSH native background jobs (`backgroundAfterSec`),
// and parallel work runs across multiple Bots (`delegate_work` queues cleanly when a
// target Bot is busy rather than spawning hidden `bot-handoff` sub-sessions).
//
// This module retains only:
// 1. Send-admission & flush-barrier idempotency helpers used by `channel.js` and `im/index.js`.
// 2. Safe startup retirement of legacy active `bot.tasks[]` and `task:*` coordination rows
//    so teams upgrading from v0.3.9–v0.4.3 never stall or lose historical chat segments.
// 3. Explicit `bot/unsupported` rejections for retired endpoints (`bot-move-to-background`, etc.).
import { closeSync, fstatSync, openSync, readSync, rmSync } from 'node:fs'
import { mkdir, open, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { assertNotDirectory, replaceFile, syncDir } from './files.js'
import { HISTORY_TIMEOUT_MS, SEND_CONFIRM_CLAIM_WAIT_MS, SOURCE_KIND, safeSendConfirmErrorCode } from './constants.js'
import { cleanText } from './diagnostics.js'
import { threadCurrentOfPart, threadOfPart } from './threads.js'
import { isTerminalTaskStatus } from '../shared/task-status.js'

const MAX_INSPECTED_SESSIONS = 128
const MAX_ADMITTED_SESSIONS = 256
const MAX_ADMITTED_OWNERS = 256
const MAX_ADMITTED_RPC_IDS_PER_SESSION = 400
const MAX_ADMITTED_RPC_IDS_PER_OWNER = 400
const MAX_SESSION_DURABILITY_SOFT = 400
const MAX_SESSION_DURABILITY_HARD = 2000
const MAX_REISSUED_RPC_IDS = 128
const MAX_DURABLE_REISSUED_PER_OWNER = 256
const MAX_DURABLE_ADMISSIONS = 2000
const MAX_DURABLE_SEND_INDEX_ENTRIES = MAX_DURABLE_ADMISSIONS * 2
const MAX_DURABLE_SESSIONS_PER_REQUEST = 16
const MAX_ADMISSIONS_AGE_MS = 7 * 24 * 3600_000
const SEND_ADMISSIONS_COMPACT_LINES = 4000
const SEND_ADMISSIONS_COMPACT_BYTES = 512 * 1024
const SEND_ADMISSIONS_COMPACT_TARGET_BYTES = 256 * 1024
const SEND_ADMISSIONS_MAX_LOAD_BYTES = 2 * 1024 * 1024
const SEND_ADMISSIONS_DISK_SCAN_CHUNK_BYTES = 64 * 1024
const SEND_ADMISSIONS_MAX_DISK_SCAN_BYTES = 16 * 1024 * 1024
const SEND_ADMISSIONS_MAX_LINE_BYTES = 64 * 1024
const SEND_ADMISSIONS_MAX_DISK_ALIAS_ENTRIES = 16_384
const SEND_ADMISSIONS_COMPACT_COOLDOWN_MS = 60_000
const MAX_SETTLED_TASKS = 50
const MAX_ARCHIVED_TASK_FALLBACK = 2000
const MAX_TIMER_MS = 2_147_483_647

const DATASYNC_UNSUPPORTED = new Set(['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL'])

const touchMapEntry = (map, key, value) => {
  map.delete(key)
  map.set(key, value)
}

const evictMapToLimit = (map, limit) => {
  let evicted = false
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
    evicted = true
  }
  return evicted
}

const parseSendAdmissionLine = (trimmed) => {
  try {
    const entry = JSON.parse(trimmed)
    if (typeof entry?.o !== 'string' || entry.o === ''
      || typeof entry?.r !== 'string' || entry.r === ''
      || typeof entry?.s !== 'string' || entry.s === ''
      || (entry?.a !== undefined && (typeof entry.a !== 'string' || entry.a === ''))) {
      return null
    }
    return {
      o: entry.o,
      r: entry.r,
      s: entry.s,
      ...(entry.a !== undefined ? { a: entry.a } : {}),
      ...(typeof entry.t === 'number' && Number.isFinite(entry.t) ? { t: entry.t } : {}),
    }
  } catch {
    return null
  }
}

const parseSendAdmissionsText = (raw, { skippedPrefix = false } = {}) => {
  let body = raw
  let truncatedNoNewline = false
  if (skippedPrefix) {
    const firstNewline = body.indexOf('\n')
    if (firstNewline === -1) {
      body = ''
      truncatedNoNewline = true
    } else {
      body = body.slice(firstNewline + 1)
    }
  }
  const entries = []
  let healthy = !truncatedNoNewline
  let lineCount = 0
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    lineCount += 1
    const entry = parseSendAdmissionLine(trimmed)
    if (entry === null) {
      healthy = false
      continue
    }
    entries.push(entry)
  }
  return {
    entries,
    healthy,
    truncatedNoNewline,
    lineCount,
    endsWithNewline: raw.length === 0 || raw.endsWith('\n'),
  }
}

const writeAll = async (fh, buf) => {
  let offset = 0
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(buf, offset, buf.length - offset)
    if (bytesWritten <= 0) throw new Error('short write while persisting send-admissions index')
    offset += bytesWritten
  }
}

const flushFileHandle = async (fh, { fullSync = false } = {}) => {
  if (fullSync || typeof fh.datasync !== 'function') {
    await fh.sync()
    return
  }
  try {
    await fh.datasync()
  } catch (error) {
    if (DATASYNC_UNSUPPORTED.has(error?.code)) {
      await fh.sync()
      return
    }
    throw error
  }
}

const readTailTextAsync = async (filePath, maxBytes) => {
  const fh = await open(filePath, 'r')
  try {
    const st = await fh.stat()
    assertNotDirectory(st, filePath, 'read')
    const fileSize = st.size
    if (fileSize <= 0) return { raw: '', fileSize: 0, skippedPrefix: false }
    const skippedPrefix = fileSize > maxBytes
    const start = skippedPrefix ? fileSize - maxBytes : 0
    const toRead = fileSize - start
    const buf = Buffer.allocUnsafe(toRead)
    let pos = 0
    while (pos < toRead) {
      const { bytesRead } = await fh.read(buf, pos, toRead - pos, start + pos)
      if (bytesRead <= 0) break
      pos += bytesRead
    }
    return { raw: buf.subarray(0, pos).toString('utf8'), fileSize, skippedPrefix }
  } finally {
    await fh.close().catch(() => {})
  }
}

const readTailTextSync = (filePath, maxBytes) => {
  const fd = openSync(filePath, 'r')
  try {
    const st = fstatSync(fd)
    assertNotDirectory(st, filePath, 'read')
    const fileSize = st.size
    if (fileSize <= 0) return { raw: '', fileSize: 0, skippedPrefix: false }
    const skippedPrefix = fileSize > maxBytes
    const start = skippedPrefix ? fileSize - maxBytes : 0
    const toRead = fileSize - start
    const buf = Buffer.allocUnsafe(toRead)
    let pos = 0
    while (pos < toRead) {
      const bytesRead = readSync(fd, buf, pos, toRead - pos, start + pos)
      if (bytesRead <= 0) break
      pos += bytesRead
    }
    return { raw: buf.subarray(0, pos).toString('utf8'), fileSize, skippedPrefix }
  } finally {
    try { closeSync(fd) } catch {}
  }
}

const createSendAdmissionsLineScanner = (onEntry, { skipFirstLine = false } = {}) => {
  let skippingFirstLine = skipFirstLine
  let droppingLongLine = false
  let carryChunks = []
  let carryBytes = 0
  const emitLine = (lineBuf) => {
    const trimmed = lineBuf.toString('utf8').trim()
    if (trimmed === '') return
    const entry = parseSendAdmissionLine(trimmed)
    if (entry !== null) onEntry(entry)
  }
  return {
    push(buf, bytesRead) {
      let start = 0
      while (start < bytesRead) {
        const nl = buf.indexOf(0x0a, start)
        const end = nl !== -1 && nl < bytesRead ? nl : -1
        if (end === -1) {
          if (!skippingFirstLine && !droppingLongLine) {
            const sliceLen = bytesRead - start
            if (carryBytes + sliceLen > SEND_ADMISSIONS_MAX_LINE_BYTES) {
              carryChunks = []
              carryBytes = 0
              droppingLongLine = true
            } else {
              carryChunks.push(Buffer.from(buf.subarray(start, bytesRead)))
              carryBytes += sliceLen
            }
          }
          break
        }
        if (skippingFirstLine) {
          skippingFirstLine = false
        } else if (droppingLongLine) {
          droppingLongLine = false
        } else {
          const sliceLen = end - start
          if (carryBytes + sliceLen <= SEND_ADMISSIONS_MAX_LINE_BYTES) {
            const lineBuf = carryChunks.length === 0
              ? buf.subarray(start, end)
              : Buffer.concat([...carryChunks, buf.subarray(start, end)], carryBytes + sliceLen)
            emitLine(lineBuf)
          }
          carryChunks = []
          carryBytes = 0
        }
        start = end + 1
      }
    },
    finish() {
      if (!skippingFirstLine && !droppingLongLine && carryBytes > 0) {
        emitLine(carryChunks.length === 1 ? carryChunks[0] : Buffer.concat(carryChunks, carryBytes))
      }
      carryChunks = []
      carryBytes = 0
    },
  }
}

const scanSendAdmissionsFileAsync = async (filePath, onEntry, { maxBytes = SEND_ADMISSIONS_MAX_DISK_SCAN_BYTES } = {}) => {
  let fh
  try {
    fh = await open(filePath, 'r')
    const st = await fh.stat()
    assertNotDirectory(st, filePath, 'read')
    const fileSize = st.size
    if (fileSize <= 0) return { scanned: true, truncated: false }
    const truncated = fileSize > maxBytes
    let offset = truncated ? fileSize - maxBytes : 0
    const scanner = createSendAdmissionsLineScanner(onEntry, { skipFirstLine: truncated })
    const buf = Buffer.allocUnsafe(SEND_ADMISSIONS_DISK_SCAN_CHUNK_BYTES)
    while (offset < fileSize) {
      const toRead = Math.min(buf.length, fileSize - offset)
      const { bytesRead } = await fh.read(buf, 0, toRead, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
      scanner.push(buf, bytesRead)
    }
    scanner.finish()
    return { scanned: true, truncated }
  } catch (error) {
    if (error?.code === 'ENOENT') return { scanned: true, truncated: false }
    return { scanned: false, truncated: true, error }
  } finally {
    if (fh !== undefined) await fh.close().catch(() => {})
  }
}

const scanSendAdmissionsFileSync = (filePath, onEntry, { maxBytes = SEND_ADMISSIONS_MAX_DISK_SCAN_BYTES } = {}) => {
  let fd
  try {
    fd = openSync(filePath, 'r')
    const st = fstatSync(fd)
    assertNotDirectory(st, filePath, 'read')
    const fileSize = st.size
    if (fileSize <= 0) return { scanned: true, truncated: false }
    const truncated = fileSize > maxBytes
    let offset = truncated ? fileSize - maxBytes : 0
    const scanner = createSendAdmissionsLineScanner(onEntry, { skipFirstLine: truncated })
    const buf = Buffer.allocUnsafe(SEND_ADMISSIONS_DISK_SCAN_CHUNK_BYTES)
    while (offset < fileSize) {
      const toRead = Math.min(buf.length, fileSize - offset)
      const bytesRead = readSync(fd, buf, 0, toRead, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
      scanner.push(buf, bytesRead)
    }
    scanner.finish()
    return { scanned: true, truncated }
  } catch (error) {
    if (error?.code === 'ENOENT') return { scanned: true, truncated: false }
    return { scanned: false, truncated: true, error }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

const retiredError = (message = 'Per-Bot background task sessions have been retired. Queue your message or delegate to another Bot.') =>
  Object.assign(new Error(message), { code: 'bot/unsupported' })

export function install(rt) {
  const { ctx, state } = rt
  let disposed = false
  let shuttingDown = false
  let shutdownDrainPromise = null
  const activeAdmissionWaiters = new Set()
  const admittedRpcIds = new Map() // sessionId -> Set<rpcId>
  const admittedLogicalRpcIds = new Map() // ownerKey -> Map<rpcId, { sessionId, durable, durableSessionId, userMessage }>
  const sessionRpcDurability = new Map() // sessionId -> Map<rpcId, { durable, userMessage }>
  const inspectedSettledSessionRpcIds = new Map() // immutable sessionId -> Map<rpcId, { userMessage: boolean }>
  const reissuedRpcIds = new Map() // scope -> Map<fromRpcId, toRpcId>
  const durableReissuedRpcIds = new Map() // ownerKey -> Map<fromRpcId, toRpcId>
  const sendAdmissionsPath = typeof rt.home === 'string' && rt.home !== '' ? join(rt.home, 'send-admissions.jsonl') : undefined
  let durableSendIndexLoaded = false
  let durableSendIndexHealthy = true
  let durableSendIndexComplete = true
  let durableSendIndexCoversDisk = true
  let durableReissueAliasesCoversDisk = true
  let durableSendIndexLoadPromise = null
  let sendAdmissionsBytes = 0
  let sendAdmissionsLines = 0
  let sendAdmissionsKnownCreated = false
  let needsLeadingNewline = false
  let nextCompactLines = SEND_ADMISSIONS_COMPACT_LINES
  let nextCompactBytes = SEND_ADMISSIONS_COMPACT_BYTES
  let lastCompactionFailedAt = 0
  let compactSeq = 0
  let pendingBatch = []
  let activeFlushPromise = null
  let lastBatchFlushResult = { ok: true, status: 'recorded' }
  let sendAdmissionsWriteQueue = Promise.resolve()
  const inFlightSendRecords = new Map() // `${o}\0${r}\0${s}\0${a ?? ''}` -> Promise<{ ok: boolean, status: string, message?: string, error?: Error }>
  const failedFlushRecordKeys = new Set() // bounded set of `${o}\0${r}\0${s}\0${a ?? ''}` keys whose disk append failed
  const durableSendIndex = new Map() // ownerKey -> Map<requestId, Set<sessionId>>
  const durableSendOrder = new Map() // `${ownerKey}\0${requestId}` -> [ownerKey, requestId]

  const hasLiveSessionOwner = id => rt.agentOf?.(id) !== undefined
    || rt.chatOwners?.has?.(id) === true
    || rt.groupOwners?.has?.(id) === true
    || rt.roomOwners?.has?.(id) === true

  const logicalOwnerOf = (ref) => {
    if (ref === undefined) return undefined
    const taskOwner = rt.taskOwners?.get(ref)
    if (taskOwner !== undefined) return taskOwner.roomId !== undefined ? { roomId: taskOwner.roomId } : { botId: taskOwner.botId }
    const botId = rt.chatOwners?.get(ref)
    if (botId !== undefined) return { botId }
    const groupOwner = rt.groupOwners?.get(ref)
    if (groupOwner !== undefined) return { roomId: groupOwner.roomId }
    const past = rt.pastOwners?.get(ref)
    if (past !== undefined) return past.roomId !== undefined ? { roomId: past.roomId } : { botId: past.botId }
    const bot = rt.botOf?.(ref)
    if (bot !== undefined) return { botId: bot.id }
    const room = rt.roomOf?.(ref)
    if (room !== undefined) return { roomId: room.id }
    return undefined
  }

  const ownerKeyOf = (owner) => {
    if (owner === undefined) return undefined
    if (owner.roomId !== undefined) return `room:${owner.roomId}`
    if (owner.botId !== undefined) return `bot:${owner.botId}`
    return undefined
  }

  const evictSessionMap = (map, limit) => {
    while (map.size > limit) {
      let victim
      for (const sid of map.keys()) {
        if (!hasLiveSessionOwner(sid)) {
          victim = sid
          break
        }
      }
      if (victim === undefined) victim = map.keys().next().value
      if (victim === undefined) break
      map.delete(victim)
    }
  }

  const addDurableReissueAlias = (ownerKey, fromRpcId, toRpcId) => {
    if (typeof ownerKey !== 'string' || ownerKey === ''
      || typeof fromRpcId !== 'string' || fromRpcId === ''
      || typeof toRpcId !== 'string' || toRpcId === ''
      || fromRpcId === toRpcId) return false
    let aliases = durableReissuedRpcIds.get(ownerKey)
    if (aliases === undefined) {
      aliases = new Map()
    }
    touchMapEntry(durableReissuedRpcIds, ownerKey, aliases)
    if (evictMapToLimit(durableReissuedRpcIds, MAX_ADMITTED_OWNERS)) {
      durableReissueAliasesCoversDisk = false
    }
    if (aliases.get(fromRpcId) === toRpcId) {
      touchMapEntry(aliases, fromRpcId, toRpcId)
      return false
    }
    touchMapEntry(aliases, fromRpcId, toRpcId)
    if (evictMapToLimit(aliases, MAX_DURABLE_REISSUED_PER_OWNER)) {
      durableReissueAliasesCoversDisk = false
    }
    return true
  }

  const evictDurableSendOwners = () => {
    while (durableSendIndex.size > MAX_ADMITTED_OWNERS) {
      const oldestOwner = durableSendIndex.keys().next().value
      if (oldestOwner === undefined) break
      durableSendIndexComplete = false
      durableSendIndexCoversDisk = false
      const ownerMap = durableSendIndex.get(oldestOwner)
      durableSendIndex.delete(oldestOwner)
      if (ownerMap !== undefined) {
        for (const reqId of ownerMap.keys()) {
          durableSendOrder.delete(`${oldestOwner}\0${reqId}`)
        }
      }
    }
  }

  const evictGlobalDurableSends = () => {
    while (durableSendOrder.size > MAX_DURABLE_SEND_INDEX_ENTRIES) {
      const first = durableSendOrder.entries().next().value
      if (first === undefined) break
      durableSendIndexComplete = false
      durableSendIndexCoversDisk = false
      const [orderKey, [evictOwner, evictReq]] = first
      durableSendOrder.delete(orderKey)
      const byRequest = durableSendIndex.get(evictOwner)
      if (byRequest !== undefined) {
        byRequest.delete(evictReq)
        if (byRequest.size === 0) durableSendIndex.delete(evictOwner)
      }
    }
  }

  const addDurableSendEntry = (ownerKey, requestId, sessionId, alias) => {
    if (typeof ownerKey !== 'string' || ownerKey === '' || typeof requestId !== 'string' || requestId === '' || typeof sessionId !== 'string' || sessionId === '') return false
    let changed = false
    let byRequest = durableSendIndex.get(ownerKey)
    if (byRequest === undefined) {
      byRequest = new Map()
    }
    touchMapEntry(durableSendIndex, ownerKey, byRequest)
    evictDurableSendOwners()
    let sessions = byRequest.get(requestId)
    if (sessions === undefined) {
      sessions = new Set()
    }
    touchMapEntry(byRequest, requestId, sessions)
    if (!sessions.has(sessionId)) {
      sessions.add(sessionId)
      changed = true
    } else {
      sessions.delete(sessionId)
      sessions.add(sessionId)
    }
    while (sessions.size > MAX_DURABLE_SESSIONS_PER_REQUEST) {
      const oldestSid = sessions.values().next().value
      if (oldestSid === undefined) break
      durableSendIndexComplete = false
      durableSendIndexCoversDisk = false
      sessions.delete(oldestSid)
    }
    touchMapEntry(durableSendOrder, `${ownerKey}\0${requestId}`, [ownerKey, requestId])
    evictGlobalDurableSends()
    if (typeof alias === 'string' && alias !== '' && alias !== requestId) {
      if (addDurableReissueAlias(ownerKey, requestId, alias)) changed = true
      if (addDurableSendEntry(ownerKey, alias, sessionId)) changed = true
    }
    return changed
  }

  const applyLoadedSendAdmissions = ({ raw, fileSize, skippedPrefix }) => {
    const { entries, healthy, lineCount, endsWithNewline } = parseSendAdmissionsText(raw, { skippedPrefix })
    if (skippedPrefix) {
      durableSendIndexComplete = false
      durableSendIndexCoversDisk = false
      durableReissueAliasesCoversDisk = false
    }
    for (const entry of entries) {
      addDurableSendEntry(entry.o, entry.r, entry.s, entry.a)
    }
    sendAdmissionsBytes = fileSize
    sendAdmissionsLines = skippedPrefix ? Math.max(lineCount, SEND_ADMISSIONS_COMPACT_LINES + 1) : lineCount
    sendAdmissionsKnownCreated = true
    needsLeadingNewline = !endsWithNewline
    if (!healthy) {
      durableSendIndexHealthy = false
      durableSendIndexComplete = false
      durableSendIndexCoversDisk = false
      durableReissueAliasesCoversDisk = false
      rt.warn?.('ds-bot: send-admissions index %s contains invalid lines; fresh sends will run cold dedupe', sendAdmissionsPath)
    }
    return durableSendIndexHealthy
  }

  const ensureDurableSendIndexLoaded = async () => {
    if (durableSendIndexLoaded) return durableSendIndexHealthy
    if (sendAdmissionsPath === undefined) {
      durableSendIndexLoaded = true
      durableSendIndexHealthy = false
      durableSendIndexComplete = false
      durableSendIndexCoversDisk = false
      durableReissueAliasesCoversDisk = false
      return false
    }
    if (durableSendIndexLoadPromise !== null) return durableSendIndexLoadPromise
    const loadPromise = (async () => {
      try {
        const data = await readTailTextAsync(sendAdmissionsPath, SEND_ADMISSIONS_MAX_LOAD_BYTES)
        if (durableSendIndexLoaded) return durableSendIndexHealthy
        durableSendIndexLoaded = true
        return applyLoadedSendAdmissions(data)
      } catch (error) {
        if (durableSendIndexLoaded) return durableSendIndexHealthy
        durableSendIndexLoaded = true
        if (error?.code === 'ENOENT') {
          durableSendIndexHealthy = true
          sendAdmissionsBytes = 0
          sendAdmissionsLines = 0
          sendAdmissionsKnownCreated = false
          needsLeadingNewline = false
          return true
        }
        durableSendIndexHealthy = false
        durableSendIndexComplete = false
        durableSendIndexCoversDisk = false
        durableReissueAliasesCoversDisk = false
        rt.warn?.('ds-bot: could not read send-admissions index %s; fresh sends will run cold dedupe: %s', sendAdmissionsPath, error?.message ?? error)
        return false
      } finally {
        if (durableSendIndexLoadPromise === loadPromise) durableSendIndexLoadPromise = null
      }
    })()
    durableSendIndexLoadPromise = loadPromise
    return loadPromise
  }

  const loadDurableSendIndexSync = () => {
    if (durableSendIndexLoaded) return durableSendIndexHealthy
    durableSendIndexLoaded = true
    if (sendAdmissionsPath === undefined) {
      durableSendIndexHealthy = false
      durableSendIndexComplete = false
      durableSendIndexCoversDisk = false
      durableReissueAliasesCoversDisk = false
      return false
    }
    try {
      const data = readTailTextSync(sendAdmissionsPath, SEND_ADMISSIONS_MAX_LOAD_BYTES)
      return applyLoadedSendAdmissions(data)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        durableSendIndexHealthy = true
        sendAdmissionsBytes = 0
        sendAdmissionsLines = 0
        sendAdmissionsKnownCreated = false
        needsLeadingNewline = false
        return true
      }
      durableSendIndexHealthy = false
      durableSendIndexComplete = false
      durableSendIndexCoversDisk = false
      durableReissueAliasesCoversDisk = false
      rt.warn?.('ds-bot: could not read send-admissions index %s; fresh sends will run cold dedupe: %s', sendAdmissionsPath, error?.message ?? error)
      return false
    }
  }

  const leaseAware = () => typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function'

  const assertSendAdmissionsWriteLease = (lease, useLease, context, { allowDisposing = false } = {}) => {
    const ro = rt.readOnly?.()
    if (ro !== undefined) {
      throw Object.assign(new Error(`This host cannot write send-admissions (${context}): ${ro}`), { code: 'bot/read-only' })
    }
    if (useLease) {
      rt.assertTeamWriteLease(lease, context, { allowDisposing })
    }
  }

  const lookupRetainedSendSessionsAsync = async (ownerKeys, requestId) => {
    const matched = new Map()
    if (sendAdmissionsPath === undefined || ownerKeys.size === 0 || typeof requestId !== 'string' || requestId === '') {
      return matched
    }
    await scanSendAdmissionsFileAsync(sendAdmissionsPath, (entry) => {
      if (!ownerKeys.has(entry.o)) return
      if (entry.r !== requestId && entry.a !== requestId) return
      let sessions = matched.get(entry.o)
      if (sessions === undefined) {
        sessions = new Set()
        matched.set(entry.o, sessions)
      }
      sessions.add(entry.s)
    })
    return matched
  }

  const lookupRetainedReissueForwardAsync = async (ownerKey, startId) => {
    const forward = new Map()
    if (sendAdmissionsPath === undefined || typeof ownerKey !== 'string' || ownerKey === '' || typeof startId !== 'string' || startId === '') {
      return forward
    }
    const frontier = new Set([startId])
    const boundedAll = new Map()
    await scanSendAdmissionsFileAsync(sendAdmissionsPath, (entry) => {
      if (entry.o !== ownerKey || entry.a === undefined || entry.a === entry.r) return
      if (frontier.has(entry.r)) {
        forward.set(entry.r, entry.a)
        frontier.add(entry.a)
      } else if (boundedAll.has(entry.r) || boundedAll.size < SEND_ADMISSIONS_MAX_DISK_ALIAS_ENTRIES) {
        boundedAll.set(entry.r, entry.a)
      }
    })
    for (const [from, to] of boundedAll) {
      if (!forward.has(from)) forward.set(from, to)
    }
    return forward
  }

  const lookupRetainedReissueReverseSync = (ownerKey, startId) => {
    const reverse = new Map()
    if (sendAdmissionsPath === undefined || typeof ownerKey !== 'string' || ownerKey === '' || typeof startId !== 'string' || startId === '') {
      return reverse
    }
    scanSendAdmissionsFileSync(sendAdmissionsPath, (entry) => {
      if (entry.o !== ownerKey || entry.a === undefined || entry.a === entry.r) return
      if (entry.a === startId || reverse.has(entry.a) || reverse.size < SEND_ADMISSIONS_MAX_DISK_ALIAS_ENTRIES) {
        reverse.set(entry.a, entry.r)
      }
    })
    return reverse
  }

  const shouldCompactSendAdmissions = () => {
    if (sendAdmissionsPath === undefined || disposed || shuttingDown) return false
    if (lastCompactionFailedAt !== 0 && Date.now() - lastCompactionFailedAt < SEND_ADMISSIONS_COMPACT_COOLDOWN_MS) {
      return false
    }
    return sendAdmissionsLines > nextCompactLines || sendAdmissionsBytes > nextCompactBytes
  }

  const compactSendAdmissions = async () => {
    if (sendAdmissionsPath === undefined || disposed || shuttingDown) return false
    if (rt.readOnly?.() !== undefined) return false
    const useLease = leaseAware()
    const lease = useLease ? rt.teamWriteLease() : undefined
    if (useLease && lease === undefined) return false
    const assertCompactLease = () => assertSendAdmissionsWriteLease(
      lease,
      useLease,
      'send-admissions:compact',
      { allowDisposing: shuttingDown },
    )
    const dir = dirname(sendAdmissionsPath)
    const tempPath = `${sendAdmissionsPath}.${process.pid}.${Date.now()}.${++compactSeq}.tmp`
    let fh
    let tempCreated = false
    try {
      assertCompactLease()
      const data = await readTailTextAsync(sendAdmissionsPath, SEND_ADMISSIONS_MAX_LOAD_BYTES)
      const { entries, truncatedNoNewline } = parseSendAdmissionsText(data.raw, { skippedPrefix: data.skippedPrefix })
      if (data.skippedPrefix && truncatedNoNewline) {
        lastCompactionFailedAt = Date.now()
        rt.warn?.('ds-bot: skipping compaction of send-admissions index %s because tail window has no newline delimiter', sendAdmissionsPath)
        return false
      }
      const now = Date.now()
      const deduped = new Map()
      for (const entry of entries) {
        const key = `${entry.o}\0${entry.r}\0${entry.s}\0${entry.a ?? ''}`
        touchMapEntry(deduped, key, entry)
      }
      const retained = [...deduped.values()].filter((entry) => {
        if (entry.t === undefined) return true
        if (now - entry.t <= MAX_ADMISSIONS_AGE_MS) return true
        return hasLiveSessionOwner(entry.s)
      })
      const bounded = retained.length > MAX_DURABLE_ADMISSIONS
        ? retained.slice(retained.length - MAX_DURABLE_ADMISSIONS)
        : retained
      const serialized = bounded.map(entry => JSON.stringify(entry))
      let totalBytes = 0
      const byteLengths = serialized.map((line) => {
        const len = Buffer.byteLength(line, 'utf8') + 1
        totalBytes += len
        return len
      })
      let startIdx = 0
      while (totalBytes > SEND_ADMISSIONS_COMPACT_TARGET_BYTES && serialized.length - startIdx > 1) {
        totalBytes -= byteLengths[startIdx]
        startIdx += 1
      }
      const finalEntries = startIdx > 0 ? bounded.slice(startIdx) : bounded
      const finalLines = startIdx > 0 ? serialized.slice(startIdx) : serialized
      const droppedEntries = data.skippedPrefix
        || retained.length < deduped.size
        || bounded.length < retained.length
        || startIdx > 0
      const buf = Buffer.from(finalLines.length > 0 ? `${finalLines.join('\n')}\n` : '', 'utf8')
      assertCompactLease()
      fh = await open(tempPath, 'wx', 0o600)
      tempCreated = true
      if (buf.length > 0) await writeAll(fh, buf)
      await flushFileHandle(fh, { fullSync: true })
      await fh.close()
      fh = undefined
      await replaceFile(tempPath, sendAdmissionsPath, assertCompactLease, { sync: useLease })
      tempCreated = false
      await syncDir(dir)
      if (droppedEntries) durableSendIndexComplete = false
      if (!disposed) {
        // Rebuild in-memory durable maps strictly from the compacted disk state plus any
        // pending-batch writes queued while compaction was in flight. Pruning records that
        // compaction just removed prevents dead entries from occupying cap slots and
        // falsely clearing `durableSendIndexCoversDisk` on the very next send.
        durableSendIndex.clear()
        durableSendOrder.clear()
        durableReissuedRpcIds.clear()
        for (const entry of finalEntries) {
          failedFlushRecordKeys.delete(`${entry.o}\0${entry.r}\0${entry.s}\0${entry.a ?? ''}`)
          addDurableSendEntry(entry.o, entry.r, entry.s, entry.a)
        }
        for (const item of pendingBatch) {
          addDurableSendEntry(item.record.o, item.record.r, item.record.s, item.record.a)
        }
        let coversDisk = true
        const retainedAliases = new Map()
        for (const entry of finalEntries) {
          const byReq = durableSendIndex.get(entry.o)
          if (byReq?.get(entry.r)?.has(entry.s) !== true) {
            coversDisk = false
          }
          if (entry.a !== undefined && entry.a !== entry.r) {
            if (byReq?.get(entry.a)?.has(entry.s) !== true) {
              coversDisk = false
            }
            retainedAliases.set(`${entry.o}\0${entry.r}`, [entry.o, entry.r, entry.a])
          }
        }
        let aliasesCoverDisk = true
        for (const [ownerKey, fromId, toId] of retainedAliases.values()) {
          if (durableReissuedRpcIds.get(ownerKey)?.get(fromId) !== toId) {
            aliasesCoverDisk = false
            break
          }
        }
        durableSendIndexCoversDisk = coversDisk
        durableReissueAliasesCoversDisk = aliasesCoverDisk
      }
      sendAdmissionsBytes = buf.length
      sendAdmissionsLines = finalLines.length
      sendAdmissionsKnownCreated = true
      needsLeadingNewline = false
      nextCompactLines = Math.max(SEND_ADMISSIONS_COMPACT_LINES, finalLines.length * 2)
      nextCompactBytes = Math.max(SEND_ADMISSIONS_COMPACT_BYTES, buf.length * 2)
      lastCompactionFailedAt = 0
      return true
    } catch (error) {
      if (fh !== undefined) {
        try { await fh.close() } catch {}
      }
      if (tempCreated) {
        await unlink(tempPath).catch(() => {})
      }
      lastCompactionFailedAt = Date.now()
      rt.warn?.('ds-bot: could not compact send-admissions index %s: %s', sendAdmissionsPath, error?.message ?? error)
      return false
    }
  }

  const classifySendAdmissionWriteError = (error) => {
    if (error?.code === 'bot/read-only') return 'read-only'
    if (error?.code === 'ELOCKLOST') return 'lease-lost'
    return 'io-error'
  }

  const markFailedFlushKey = (recKey) => {
    if (typeof recKey !== 'string' || recKey === '') return
    failedFlushRecordKeys.delete(recKey)
    failedFlushRecordKeys.add(recKey)
    while (failedFlushRecordKeys.size > MAX_DURABLE_ADMISSIONS) {
      const oldest = failedFlushRecordKeys.values().next().value
      if (oldest === undefined) break
      failedFlushRecordKeys.delete(oldest)
    }
  }

  const appendSendAdmissionRecords = async (items) => {
    if (sendAdmissionsPath === undefined) {
      durableSendIndexHealthy = false
      return { ok: false, status: 'bypassed' }
    }
    const assertBatchLeases = () => {
      const checked = new Set()
      for (const item of items) {
        if (!item.useLease) {
          const ro = rt.readOnly?.()
          if (ro !== undefined) {
            throw Object.assign(new Error(`This host cannot write send-admissions (send-admissions:append): ${ro}`), { code: 'bot/read-only' })
          }
          continue
        }
        if (checked.has(item.lease)) continue
        checked.add(item.lease)
        assertSendAdmissionsWriteLease(item.lease, true, 'send-admissions:append', { allowDisposing: shuttingDown })
      }
    }
    const dir = dirname(sendAdmissionsPath)
    const created = !sendAdmissionsKnownCreated
    const prefix = needsLeadingNewline ? '\n' : ''
    const payload = `${prefix}${items.map(item => JSON.stringify(item.record)).join('\n')}\n`
    const buf = Buffer.from(payload, 'utf8')
    let fh
    try {
      assertBatchLeases()
      try {
        fh = await open(sendAdmissionsPath, 'a', 0o600)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        await mkdir(dir, { recursive: true })
        assertBatchLeases()
        fh = await open(sendAdmissionsPath, 'a', 0o600)
      }
      assertBatchLeases()
      await writeAll(fh, buf)
      await flushFileHandle(fh, { fullSync: created })
      await fh.close()
      fh = undefined
      if (created) await syncDir(dir)
      sendAdmissionsKnownCreated = true
      needsLeadingNewline = false
      sendAdmissionsBytes += buf.length
      sendAdmissionsLines += items.length
      return { ok: true, status: 'recorded' }
    } catch (error) {
      if (fh !== undefined) {
        try { await fh.close() } catch {}
      }
      durableSendIndexHealthy = false
      rt.warn?.('ds-bot: could not append send-admissions index %s; fresh sends will run cold dedupe: %s', sendAdmissionsPath, error?.message ?? error)
      return { ok: false, status: classifySendAdmissionWriteError(error), error }
    }
  }

  const drainPendingBatch = () => {
    if (activeFlushPromise !== null) return activeFlushPromise
    const flushPromise = sendAdmissionsWriteQueue.then(async () => {
      try {
        while (pendingBatch.length > 0) {
          const batch = pendingBatch.splice(0, pendingBatch.length)
          let outcome = { ok: false, status: 'io-error' }
          try {
            await ensureDurableSendIndexLoaded()
            // Re-touch in-memory entries after lazy disk load so newly recorded
            // entries stay MRU and cannot be evicted by older lines loaded from disk.
            if (!disposed) {
              for (const item of batch) {
                addDurableSendEntry(item.record.o, item.record.r, item.record.s, item.record.a)
              }
            }
            outcome = await appendSendAdmissionRecords(batch)
            if (outcome.ok) {
              for (const item of batch) failedFlushRecordKeys.delete(item.recKey)
              if (!disposed && !shuttingDown && shouldCompactSendAdmissions()) {
                await compactSendAdmissions()
              }
            } else {
              for (const item of batch) markFailedFlushKey(item.recKey)
            }
          } catch (error) {
            durableSendIndexHealthy = false
            rt.warn?.('ds-bot: could not flush send-admissions index %s; fresh sends will run cold dedupe: %s', sendAdmissionsPath, error?.message ?? error)
            outcome = { ok: false, status: classifySendAdmissionWriteError(error), error }
            for (const item of batch) markFailedFlushKey(item.recKey)
          }
          lastBatchFlushResult = outcome
          for (const item of batch) item.resolve(outcome)
        }
      } finally {
        if (activeFlushPromise === flushPromise) activeFlushPromise = null
        if (pendingBatch.length > 0) void drainPendingBatch()
      }
    })
    activeFlushPromise = flushPromise
    sendAdmissionsWriteQueue = flushPromise.then(() => {}, () => {})
    return flushPromise
  }

  const stopSendAdmissions = () => {
    shuttingDown = true
    if (shutdownDrainPromise !== null) return shutdownDrainPromise
    const hasPendingWrites = activeFlushPromise !== null || pendingBatch.length > 0
    const drain = hasPendingWrites ? drainPendingBatch() : sendAdmissionsWriteQueue
    shutdownDrainPromise = drain.then(() => {}, () => {})
    return shutdownDrainPromise
  }

  const recordSendAttemptOutcome = ({ ref, sessionId, requestId, promptRequestId } = {}) => {
    if (typeof requestId !== 'string' || requestId === '' || requestId.startsWith('im:') || requestId.startsWith('api:')) {
      return Promise.resolve({ ok: false, status: 'bypassed' })
    }
    if (typeof sessionId !== 'string' || sessionId === '') {
      return Promise.resolve({ ok: false, status: 'bypassed' })
    }
    const ownerKey = ownerKeyOf(logicalOwnerOf(sessionId) ?? logicalOwnerOf(ref))
    if (ownerKey === undefined) {
      return Promise.resolve({ ok: false, status: 'bypassed' })
    }
    if (disposed || shuttingDown) {
      return Promise.resolve({ ok: false, status: 'shutdown' })
    }
    const alias = typeof promptRequestId === 'string' && promptRequestId !== '' && promptRequestId !== requestId
      ? promptRequestId
      : undefined
    const recKey = `${ownerKey}\0${requestId}\0${sessionId}\0${alias ?? ''}`
    const existingInFlight = inFlightSendRecords.get(recKey)
    if (existingInFlight !== undefined) return existingInFlight
    const readOnlyReason = rt.readOnly?.()
    if (readOnlyReason !== undefined) {
      durableSendIndexHealthy = false
      return Promise.resolve({ ok: false, status: 'read-only', message: readOnlyReason })
    }
    const useLease = leaseAware()
    const lease = useLease ? rt.teamWriteLease() : undefined
    if (useLease && lease === undefined) {
      durableSendIndexHealthy = false
      return Promise.resolve({ ok: false, status: 'lease-lost' })
    }
    const changed = addDurableSendEntry(ownerKey, requestId, sessionId, alias) || failedFlushRecordKeys.has(recKey)
    if (sendAdmissionsPath === undefined) {
      durableSendIndexHealthy = false
      return Promise.resolve({ ok: false, status: 'bypassed' })
    }
    if (!changed) {
      if (activeFlushPromise !== null || pendingBatch.length > 0) {
        return drainPendingBatch().then(() => lastBatchFlushResult)
      }
      return Promise.resolve({ ok: true, status: 'recorded' })
    }
    const record = {
      o: ownerKey,
      r: requestId,
      s: sessionId,
      ...(alias !== undefined ? { a: alias } : {}),
      t: Date.now(),
    }
    const promise = new Promise((resolve) => {
      pendingBatch.push({ recKey, record, lease, useLease, resolve })
      void drainPendingBatch()
    })
    inFlightSendRecords.set(recKey, promise)
    void promise.finally(() => {
      if (inFlightSendRecords.get(recKey) === promise) inFlightSendRecords.delete(recKey)
    })
    return promise
  }

  const recordSendAttempt = ({ ref, sessionId, requestId, promptRequestId, rejectOnFailure = false } = {}) => {
    const isReissue = typeof promptRequestId === 'string' && promptRequestId !== '' && promptRequestId !== requestId
    return recordSendAttemptOutcome({ ref, sessionId, requestId, promptRequestId }).then((outcome) => {
      if (outcome.ok) return true
      if (!rejectOnFailure || outcome.status === 'bypassed') return false
      if (outcome.status === 'shutdown') {
        throw Object.assign(
          new Error('The host is shutting down. Retry with the same requestId.'),
          { code: 'bot/unavailable', details: { requestId } },
        )
      }
      if (outcome.status === 'read-only') {
        const msg = typeof outcome.message === 'string' && outcome.message !== ''
          ? outcome.message
          : (typeof outcome.error?.message === 'string' && outcome.error.message !== '' ? outcome.error.message : 'This host is read-only.')
        throw Object.assign(new Error(msg), { code: 'bot/read-only', details: { requestId } })
      }
      if (outcome.status === 'lease-lost') {
        const ro = rt.readOnly?.()
        if (ro !== undefined) {
          throw Object.assign(new Error(ro), { code: 'bot/read-only', details: { requestId } })
        }
        throw Object.assign(
          new Error('This host lost write access before recording the send. Retry with the same requestId.'),
          { code: 'bot/unavailable', details: { requestId } },
        )
      }
      if (isReissue) {
        throw Object.assign(
          new Error('The message could not be recorded to disk. Retry with the same requestId.'),
          { code: 'bot/unavailable', details: { requestId } },
        )
      }
      return false
    })
  }

  const releaseSessionAdmissions = (sessionId, { reason } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    admittedRpcIds.delete(sessionId)
    sessionRpcDurability.delete(sessionId)
    reissuedRpcIds.delete(sessionId)
    if (reason === 'bot-deleted' || reason === 'room-deleted' || reason === 'agent-removed' || reason === 'task-pruned') {
      inspectedSettledSessionRpcIds.delete(sessionId)
    }
    if (reason === 'bot-deleted' || reason === 'room-deleted') {
      const ownerKey = ownerKeyOf(logicalOwnerOf(sessionId))
      if (ownerKey !== undefined) {
        admittedLogicalRpcIds.delete(ownerKey)
        reissuedRpcIds.delete(ownerKey)
        durableReissuedRpcIds.delete(ownerKey)
        const byRequest = durableSendIndex.get(ownerKey)
        if (byRequest !== undefined) {
          durableSendIndex.delete(ownerKey)
          for (const reqId of byRequest.keys()) {
            durableSendOrder.delete(`${ownerKey}\0${reqId}`)
          }
        }
      }
    }
  }
  const offSessionReleased = rt.onSessionReleased?.(releaseSessionAdmissions)
  const offLockTakeover = rt.onLockTakeover?.(() => {
    if (!disposed && !shuttingDown) {
      durableSendIndexLoaded = false
      durableSendIndexLoadPromise = null
      failedFlushRecordKeys.clear()
    }
  })

  ctx.effect?.(() => () => {
    disposed = true
    shuttingDown = true
    offSessionReleased?.()
    offLockTakeover?.()
    for (const finish of [...activeAdmissionWaiters]) finish()
    const retireDone = stopRetiringTasks()
    const hasPendingWrites = activeFlushPromise !== null || pendingBatch.length > 0
    const writesDone = stopSendAdmissions()
    admittedRpcIds.clear()
    admittedLogicalRpcIds.clear()
    sessionRpcDurability.clear()
    inspectedSettledSessionRpcIds.clear()
    reissuedRpcIds.clear()
    archivedTaskSessions.clear()
    const clearDurableState = () => {
      inFlightSendRecords.clear()
      failedFlushRecordKeys.clear()
      durableReissuedRpcIds.clear()
      durableSendIndex.clear()
      durableSendOrder.clear()
      durableSendIndexLoaded = false
      durableSendIndexHealthy = true
      durableSendIndexComplete = true
      durableSendIndexCoversDisk = true
      durableReissueAliasesCoversDisk = true
      durableSendIndexLoadPromise = null
      sendAdmissionsBytes = 0
      sendAdmissionsLines = 0
      sendAdmissionsKnownCreated = false
      needsLeadingNewline = false
      nextCompactLines = SEND_ADMISSIONS_COMPACT_LINES
      nextCompactBytes = SEND_ADMISSIONS_COMPACT_BYTES
      lastCompactionFailedAt = 0
      lastBatchFlushResult = { ok: true, status: 'recorded' }
    }
    if (!hasPendingWrites) clearDurableState()
    return Promise.allSettled([retireDone, writesDone]).then(clearDurableState)
  }, 'ds-bot: retired bot-tasks cleanup')

  const isLocalCliBot = (bot, session) => {
    const ref = bot?.model ?? bot?.appliedModel ?? rt.cachedDefault?.()
    if (rt.localAgentBadge?.(ref) !== undefined || rt.isLocalAgentRef?.(ref) === true) return true
    const provider = session?.requestHeader?.()?.config?.provider
    return provider !== undefined && rt.isLocalAgentRoute?.(provider) === true
  }

  const isLocalCliSession = (sessionId) => {
    if (sessionId === undefined) return false
    const botId = rt.chatOwners.get(sessionId) ?? rt.groupOwners.get(sessionId)?.botId ?? rt.taskOwners?.get(sessionId)?.botId
    const bot = botId === undefined ? undefined : rt.botOf(botId)
    const session = ctx.get?.('agents')?.get?.(sessionId)?.session
    return isLocalCliBot(bot, session)
  }

  const noteSessionAdmittedRpc = (sessionId, rpcId) => {
    if (sessionId === undefined || rpcId === undefined) return
    let set = admittedRpcIds.get(sessionId)
    if (set === undefined) {
      set = new Set()
    }
    touchMapEntry(admittedRpcIds, sessionId, set)
    evictSessionMap(admittedRpcIds, MAX_ADMITTED_SESSIONS)
    set.delete(rpcId)
    set.add(rpcId)
    if (set.size > MAX_ADMITTED_RPC_IDS_PER_SESSION) set.delete(set.values().next().value)
  }

  const noteLogicalAdmittedRpc = (sessionId, rpcId, { durable = false, userMessage = false } = {}) => {
    if (rpcId === undefined) return
    const ownerKey = ownerKeyOf(logicalOwnerOf(sessionId))
    if (ownerKey === undefined) return
    let logical = admittedLogicalRpcIds.get(ownerKey)
    if (logical === undefined) {
      logical = new Map()
    }
    touchMapEntry(admittedLogicalRpcIds, ownerKey, logical)
    evictMapToLimit(admittedLogicalRpcIds, MAX_ADMITTED_OWNERS)
    const prev = logical.get(rpcId)
    logical.delete(rpcId)
    let nextDurable = prev?.durable === true
    let nextDurableSessionId = prev?.durableSessionId
    let nextUserMessage = prev?.userMessage === true
    if (prev?.durable === true && prev?.userMessage === true) {
      // An append-only user/message durability proof stays permanently valid across switches.
      nextDurable = true
      nextUserMessage = true
      nextDurableSessionId = prev.durableSessionId ?? prev.sessionId
    } else if (durable === true) {
      nextDurable = true
      nextDurableSessionId = sessionId ?? prev?.durableSessionId ?? prev?.sessionId
      nextUserMessage = userMessage === true
    }
    logical.set(rpcId, {
      sessionId: sessionId ?? prev?.sessionId,
      durable: nextDurable,
      durableSessionId: nextDurableSessionId,
      userMessage: nextUserMessage,
    })
    if (logical.size > MAX_ADMITTED_RPC_IDS_PER_OWNER) logical.delete(logical.keys().next().value)
  }

  const noteSessionRpcDurability = (sessionId, rpcId, { durable = false, userMessage = false } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '' || typeof rpcId !== 'string' || rpcId === '') return
    let map = sessionRpcDurability.get(sessionId)
    if (map === undefined) {
      map = new Map()
    }
    touchMapEntry(sessionRpcDurability, sessionId, map)
    evictSessionMap(sessionRpcDurability, MAX_ADMITTED_SESSIONS)
    const prev = map.get(rpcId)
    map.delete(rpcId)
    let nextDurable = prev?.durable === true
    let nextUserMessage = prev?.userMessage === true
    if (prev?.durable === true && prev?.userMessage === true) {
      nextDurable = true
      nextUserMessage = true
    } else if (durable === true) {
      nextDurable = true
      nextUserMessage = userMessage === true || prev?.userMessage === true
    }
    map.set(rpcId, { durable: nextDurable, userMessage: nextUserMessage })
    if (map.size > MAX_SESSION_DURABILITY_SOFT) {
      for (const [key, entry] of map) {
        if (entry.durable === true) {
          map.delete(key)
          break
        }
      }
      if (map.size > MAX_SESSION_DURABILITY_HARD) map.delete(map.keys().next().value)
    }
  }

  const noteAdmittedRpc = (sessionId, rpcId, opts) => {
    noteSessionAdmittedRpc(sessionId, rpcId)
    noteSessionRpcDurability(sessionId, rpcId, opts)
    noteLogicalAdmittedRpc(sessionId, rpcId, opts)
  }

  // The cache records where admission evidence was last seen; it can never be
  // proof by itself for anything short of an append-only user/message. Inbox
  // evidence is volatile: a pending entry can be claimed and cancelled before
  // its user/message write, or discarded outright, and nothing in the cache
  // observes that loss. Only re-derived evidence may keep reporting those ids
  // as admitted — the cache entry is dropped so the next scan re-derives from
  // the live session or the on-disk archive instead of repeating a phantom.
  const dropAdmittedRpc = (sessionId, rpcId) => {
    if (rpcId === undefined) return
    if (sessionId !== undefined) {
      const set = admittedRpcIds.get(sessionId)
      if (set !== undefined) {
        set.delete(rpcId)
        if (set.size === 0) admittedRpcIds.delete(sessionId)
      }
    }
    for (const [ownerKey, logical] of admittedLogicalRpcIds) {
      if (!logical.has(rpcId)) continue
      const hit = logical.get(rpcId)
      if (sessionId !== undefined && hit?.sessionId !== undefined && hit.sessionId !== sessionId) continue
      if (hit?.userMessage === true) continue
      logical.delete(rpcId)
      if (logical.size === 0) admittedLogicalRpcIds.delete(ownerKey)
    }
  }

  const noteSendPrompted = (sessionId, rpcId) => {
    if (sessionId === undefined || rpcId === undefined) return
    noteLogicalAdmittedRpc(sessionId, rpcId)
    noteSessionRpcDurability(sessionId, rpcId)
    noteSessionAdmittedRpc(sessionId, rpcId)
  }

  const noteRoomLedgerRpcDurable = (roomId, sessionId, rpcId) => {
    if (typeof rpcId !== 'string') return
    const trimmed = rpcId.trim()
    if (trimmed === '') return
    const sid = typeof sessionId === 'string' && sessionId !== ''
      ? sessionId
      : (typeof roomId === 'string' && roomId !== '' ? rt.sessionOfRoom?.(rt.roomOf(roomId)) : undefined)
    if (typeof sid === 'string' && sid !== '') {
      noteAdmittedRpc(sid, trimmed, { durable: true, userMessage: true })
    }
    rt.publishFeed?.('send-confirmed', {
      requestId: trimmed,
      ...(typeof sid === 'string' && sid !== '' ? { sessionId: sid } : {}),
      ...(typeof roomId === 'string' && roomId !== '' ? { chatId: roomId } : {}),
    })
  }

  const isUserMessageDurable = (sessionId, rpcId, { liveFrame = false } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '' || typeof rpcId !== 'string' || rpcId === '') return false
    const owner = logicalOwnerOf(sessionId)
    if (owner?.roomId !== undefined && typeof rt.findRoomLedgerRpc === 'function') {
      const ledgerHit = rt.findRoomLedgerRpc(owner.roomId, rpcId)
      if (ledgerHit?.found === true) {
        return !liveFrame && ledgerHit.persisted === true
      }
    }
    const perSession = sessionRpcDurability.get(sessionId)?.get(rpcId)
    if (perSession?.durable === true) {
      if (perSession.userMessage === true || !isSupersededPart(sessionId)) return true
    }
    const ownerKey = ownerKeyOf(owner)
    const logicalHit = ownerKey === undefined ? undefined : admittedLogicalRpcIds.get(ownerKey)?.get(rpcId)
    if (logicalHit?.durable === true) {
      const durableSid = logicalHit.durableSessionId ?? logicalHit.sessionId
      if (logicalHit.userMessage === true || (typeof durableSid === 'string' && !isSupersededPart(durableSid))) {
        return true
      }
    }
    if (liveFrame === true) return false
    if (perSession !== undefined && perSession.durable !== true) return false
    if (logicalHit !== undefined && logicalHit.durable !== true) return false
    if (admittedRpcIds.get(sessionId)?.has(rpcId) === true) return false
    return true
  }

  // One pass over an event log that separates two fundamentally different kinds of
  // admission evidence: ids recorded as an append-only `user/message` (a turn that
  // actually started; it stays on that part's transcript forever) versus ids still
  // pending in the replayed inbox (durable input, but only consumable while the part
  // is live — a retired part never runs again, so a pending inbox entry stranded
  // there is no proof the owning conversation durably has the message).
  const isRoomSessionId = (sid) => logicalOwnerOf(sid)?.roomId !== undefined
  const isStoppedAbortTurnEnd = (ev) => (
    ev?.type === 'turn/end'
    && ev.data?.reason?.kind === 'aborted'
    && ev.data?.reason?.reason?.kind === 'hook'
    && ev.data?.reason?.reason?.reason === 'ds-bot/stopped'
  )

  const classifyAdmittedEvidence = (events, { includeCompletedRoomClaims = false, isRoomClaimCancelled } = {}) => {
    const admitted = new Set()
    const userMessages = new Set()
    const completedClaims = new Set()
    const abortedStoppedClaims = new Set()
    if (!Array.isArray(events)) return { admitted, userMessages, completedClaims, abortedStoppedClaims }
    const pending = { __proto__: null, 'next-turn': [], 'next-step': [] }
    const turnClaimed = []
    const recoverableAborted = []
    const dropFrom = (list, id) => {
      if (id === undefined) return
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].inboxId === id || list[i].rpcId === id) list.splice(i, 1)
      }
    }
    for (const ev of events) {
      if (ev?.type === 'turn/end') {
        if (includeCompletedRoomClaims && ev.data?.reason?.kind === 'completed') {
          for (const { inboxId, rpcId } of turnClaimed) {
            if (inboxId !== undefined) { admitted.add(inboxId); completedClaims.add(inboxId); dropFrom(recoverableAborted, inboxId) }
            if (rpcId !== undefined) { admitted.add(rpcId); completedClaims.add(rpcId); dropFrom(recoverableAborted, rpcId) }
          }
        } else if (includeCompletedRoomClaims && isStoppedAbortTurnEnd(ev)) {
          for (const { inboxId, rpcId } of turnClaimed) {
            if (typeof isRoomClaimCancelled === 'function' && isRoomClaimCancelled({ inboxId, rpcId }) === true) continue
            if ((inboxId !== undefined && userMessages.has(inboxId)) || (rpcId !== undefined && userMessages.has(rpcId))) continue
            dropFrom(recoverableAborted, inboxId)
            dropFrom(recoverableAborted, rpcId)
            recoverableAborted.push({ inboxId, rpcId })
          }
        }
        turnClaimed.length = 0
        continue
      }
      if (ev?.type === 'user/message') {
        for (const id of [ev.data?.id, ev.data?.message?.id, ev.data?.source?.rpcId]) {
          if (id !== undefined) {
            admitted.add(id)
            userMessages.add(id)
            dropFrom(recoverableAborted, id)
            dropFrom(turnClaimed, id)
          }
        }
      } else if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        const inbox = pending[ev.data.target]
        if (inbox !== undefined) {
          const start = ev.data.start
          const removedCount = ev.data.removedCount ?? 0
          const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
          if (Number.isSafeInteger(start) && start >= 0 && start <= inbox.length
            && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= inbox.length) {
            const removed = inbox.splice(start, removedCount, ...inserted)
            for (const msg of inserted) {
              if (msg?.source?.kind !== 'user') continue
              // Re-inserting into inbox consumes any earlier `ds-bot/stopped` abort evidence;
              // durability from this point on depends strictly on what happens to the restored item.
              dropFrom(recoverableAborted, msg?.id)
              dropFrom(recoverableAborted, msg?.source?.rpcId)
            }
            if (includeCompletedRoomClaims && inserted.length === 0 && ev.data.outcome !== 'canceled') {
              for (const msg of removed) {
                if (msg?.source?.kind !== 'user') continue
                const inboxId = msg?.id !== undefined ? msg.id : undefined
                const rpcId = msg?.source?.rpcId !== undefined ? msg.source.rpcId : undefined
                if (inboxId !== undefined || rpcId !== undefined) turnClaimed.push({ inboxId, rpcId })
              }
            }
          }
        }
      }
    }
    for (const list of [pending['next-turn'], pending['next-step']]) {
      for (const msg of list) {
        if (msg?.id !== undefined) { admitted.add(msg.id); dropFrom(recoverableAborted, msg.id) }
        if (msg?.source?.rpcId !== undefined) { admitted.add(msg.source.rpcId); dropFrom(recoverableAborted, msg.source.rpcId) }
      }
    }
    for (const { inboxId, rpcId } of recoverableAborted) {
      if ((inboxId !== undefined && userMessages.has(inboxId)) || (rpcId !== undefined && userMessages.has(rpcId))) continue
      if (inboxId !== undefined) { admitted.add(inboxId); abortedStoppedClaims.add(inboxId) }
      if (rpcId !== undefined) { admitted.add(rpcId); abortedStoppedClaims.add(rpcId) }
    }
    return { admitted, userMessages, completedClaims, abortedStoppedClaims }
  }

  const collectAdmittedIdsFromEvents = (events, claimed, { includeCompletedRoomClaims = false, isRoomClaimCancelled } = {}) => {
    if (claimed === undefined) return classifyAdmittedEvidence(events, { includeCompletedRoomClaims, isRoomClaimCancelled }).admitted
    const found = new Set()
    if (!Array.isArray(events)) return found
    const pending = { __proto__: null, 'next-turn': [], 'next-step': [] }
    const turnClaimed = []
    const recoverableAborted = []
    const dropFrom = (list, id) => {
      if (id === undefined) return
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].inboxId === id || list[i].rpcId === id) list.splice(i, 1)
      }
    }
    for (const ev of events) {
      if (ev?.type === 'turn/end') {
        if (includeCompletedRoomClaims && ev.data?.reason?.kind === 'completed') {
          for (const { inboxId, rpcId } of turnClaimed) {
            if (inboxId !== undefined) { found.add(inboxId); dropFrom(recoverableAborted, inboxId) }
            if (rpcId !== undefined) { found.add(rpcId); dropFrom(recoverableAborted, rpcId) }
          }
        } else if (includeCompletedRoomClaims && isStoppedAbortTurnEnd(ev)) {
          for (const { inboxId, rpcId } of turnClaimed) {
            if (typeof isRoomClaimCancelled === 'function' && isRoomClaimCancelled({ inboxId, rpcId }) === true) continue
            dropFrom(recoverableAborted, inboxId)
            dropFrom(recoverableAborted, rpcId)
            recoverableAborted.push({ inboxId, rpcId })
          }
        }
        turnClaimed.length = 0
        claimed.clear()
      }
      if (ev?.type === 'user/message') {
        if (ev.data?.id !== undefined) { found.add(ev.data.id); dropFrom(turnClaimed, ev.data.id); dropFrom(recoverableAborted, ev.data.id) }
        if (ev.data?.message?.id !== undefined) { found.add(ev.data.message.id); dropFrom(turnClaimed, ev.data.message.id); dropFrom(recoverableAborted, ev.data.message.id) }
        if (ev.data?.source?.rpcId !== undefined) { found.add(ev.data.source.rpcId); dropFrom(turnClaimed, ev.data.source.rpcId); dropFrom(recoverableAborted, ev.data.source.rpcId) }
      } else if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        const inbox = pending[ev.data.target]
        if (inbox !== undefined) {
          const start = ev.data.start
          const removedCount = ev.data.removedCount ?? 0
          const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
          if (Number.isSafeInteger(start) && start >= 0 && start <= inbox.length
            && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= inbox.length) {
            const removed = inbox.splice(start, removedCount, ...inserted)
            for (const msg of inserted) {
              if (msg?.source?.kind !== 'user') continue
              dropFrom(recoverableAborted, msg?.id)
              dropFrom(recoverableAborted, msg?.source?.rpcId)
            }
            if (inserted.length === 0 && ev.data.outcome !== 'canceled') {
              for (const msg of removed) {
                claimed.add(msg?.id)
                claimed.add(msg?.source?.rpcId)
                if (includeCompletedRoomClaims && msg?.source?.kind === 'user') {
                  const inboxId = msg?.id !== undefined ? msg.id : undefined
                  const rpcId = msg?.source?.rpcId !== undefined ? msg.source.rpcId : undefined
                  if (inboxId !== undefined || rpcId !== undefined) turnClaimed.push({ inboxId, rpcId })
                }
              }
            }
          }
        }
      }
    }
    for (const list of [pending['next-turn'], pending['next-step']]) {
      for (const msg of list) {
        if (msg?.id !== undefined) { found.add(msg.id); dropFrom(recoverableAborted, msg.id) }
        if (msg?.source?.rpcId !== undefined) { found.add(msg.source.rpcId); dropFrom(recoverableAborted, msg.source.rpcId) }
      }
    }
    for (const { inboxId, rpcId } of recoverableAborted) {
      if (inboxId !== undefined) found.add(inboxId)
      if (rpcId !== undefined) found.add(rpcId)
    }
    return found
  }

  // The session a send to `ref` would reach now, mirroring `channel.js`:
  // an earlier part of a thread resolves to that thread's live part.
  const sendTargetOf = (ref) => {
    const past = rt.pastOwners.get(ref)
    const room = rt.roomOf(ref) ?? (past?.roomId !== undefined ? rt.roomOf(past.roomId) : undefined)
    const ownTarget = (() => {
      if (rt.botOf(ref)) return rt.chatOf(ref)
      const taskOwner = rt.taskOwners?.get(ref)
      if (taskOwner !== undefined) {
        if (taskOwner.roomId !== undefined) {
          const ownerRoom = rt.roomOf(taskOwner.roomId)
          return ownerRoom === undefined ? undefined : rt.sessionOfRoom(ownerRoom)
        }
        return rt.chatOf(taskOwner.botId)
      }
      if (past !== undefined && past.roomId === undefined) {
        const bot = rt.botOf(past.botId)
        if (threadOfPart(bot, ref)?.thread === 'task') return rt.chatOf(past.botId)
        return threadCurrentOfPart(bot, ref) ?? rt.chatOf(past.botId)
      }
      return undefined
    })()
    return ownTarget ?? (room !== undefined ? rt.sessionOfRoom(room) : ref)
  }

  // A part superseded by a newer one: it is recorded as a past part of its owner
  // and the owner's live target no longer is this session. Its pending inbox can
  // never be consumed again, so unconsumed inbox evidence on it must be confirmed
  // on the replacement part instead of being trusted as durable.
  const isSupersededPart = (sid) => {
    if (rt.pastOwners?.has?.(sid) !== true) return false
    if (rt.isBotSession?.(sid) === true || rt.roomOwners?.has?.(sid) === true) return false
    const current = sendTargetOf(sid)
    return typeof current === 'string' && current !== '' && current !== sid
  }

  // A completed empty turn on a retired room part can be a `parts.js` handoff takeover
  // (where the message was forwarded onto the replacement part and must be proven there),
  // never permanent transcript proof on the superseded part.
  const canTrustCompletedRoomClaims = (sid) => isRoomSessionId(sid) && !isSupersededPart(sid)
  const roomClaimCancelChecker = (sid) => (
    canTrustCompletedRoomClaims(sid)
      ? (identity => rt.isRoomIdentityCancelled?.(sid, { ...identity, persistedOnly: true }) === true)
      : undefined
  )

  const liveAgentAdmission = (agent, requestId) => {
    if (requestId === undefined || agent === undefined) return { admitted: false, abortedStoppedOnly: false }
    for (const list of [agent.inbox?.nextStep ?? [], agent.inbox?.nextTurn ?? []]) {
      if (list.some(msg => msg?.id === requestId || msg?.source?.rpcId === requestId)) {
        return { admitted: true, abortedStoppedOnly: false }
      }
    }
    const classified = classifyAdmittedEvidence(agent.session?.snapshotEvents?.(), {
      includeCompletedRoomClaims: canTrustCompletedRoomClaims(agent.id),
      isRoomClaimCancelled: roomClaimCancelChecker(agent.id),
    })
    if (!classified.admitted.has(requestId)) return { admitted: false, abortedStoppedOnly: false }
    return {
      admitted: true,
      abortedStoppedOnly: classified.abortedStoppedClaims.has(requestId)
        && !classified.userMessages.has(requestId)
        && !classified.completedClaims.has(requestId),
    }
  }

  const isAdmittedOn = (agent, rpcId) => liveAgentAdmission(agent, rpcId).admitted

  const isClaimedInTurn = (agent, id) => {
    if (id === undefined || agent?.status !== 'running') return false
    const claimed = new Set()
    const admitted = collectAdmittedIdsFromEvents(agent.session?.snapshotEvents?.(), claimed)
    return claimed.has(id) && !admitted.has(id)
  }

  // Re-derives not just WHETHER one id is admitted evidence on a live session
  // right now, but WHICH KIND of evidence it is: 'userMessage' (the append-only
  // transcript receipt), 'inbox' (still pending in either replayed inbox list),
  // or 'claimed' (spliced out by the in-flight turn but not yet written as its
  // user/message). The kind decides what a re-verified durability proof may
  // still claim: a claim only proves the message is being processed — the turn
  // can still die before the user/message write — so it must NEVER back a
  // `durable: true` verdict, no matter what durability the pre-claim inbox
  // evidence once earned.
  const liveAdmissionKind = (sid, requestId) => {
    if (typeof sid !== 'string' || sid === '' || requestId === undefined) return undefined
    const includeCompletedRoomClaims = canTrustCompletedRoomClaims(sid)
    const isRoomClaimCancelled = roomClaimCancelChecker(sid)
    const inspectEvents = (events) => {
      if (!Array.isArray(events)) return undefined
      const claimed = new Set()
      const admitted = collectAdmittedIdsFromEvents(events, claimed, { includeCompletedRoomClaims, isRoomClaimCancelled })
      // user/message first: an append-only transcript receipt outranks every
      // volatile inbox shape the same id may also appear under.
      const userMessage = events.some(ev => ev?.type === 'user/message' && (
        ev.data?.id === requestId || ev.data?.message?.id === requestId || ev.data?.source?.rpcId === requestId
      ))
      if (userMessage) return 'userMessage'
      if (includeCompletedRoomClaims) {
        const classified = classifyAdmittedEvidence(events, { includeCompletedRoomClaims: true, isRoomClaimCancelled })
        if (classified.completedClaims.has(requestId) || classified.abortedStoppedClaims.has(requestId)) {
          return 'inbox'
        }
      }
      // Pending-in-inbox outranks the claim: both are reconstructed from the
      // same splice history, so an id still pending is the durable shape.
      const pending = { __proto__: null, 'next-turn': [], 'next-step': [] }
      for (const ev of events) {
        if (ev?.type !== 'agent/inbox/spliced' || !ev.data) continue
        const inbox = pending[ev.data.target]
        if (inbox === undefined) continue
        const start = ev.data.start
        const removedCount = ev.data.removedCount ?? 0
        const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
        if (Number.isSafeInteger(start) && start >= 0 && start <= inbox.length
          && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= inbox.length) {
          inbox.splice(start, removedCount, ...inserted)
        }
      }
      for (const list of [pending['next-turn'], pending['next-step']]) {
        if (list.some(msg => msg?.id === requestId || msg?.source?.rpcId === requestId)) return 'inbox'
      }
      if (admitted.has(requestId)) return 'inbox'
      if (claimed.has(requestId)) return 'claimed'
      return undefined
    }
    const agent = ctx.get?.('agents')?.get?.(sid)
    if (agent !== undefined) {
      for (const list of [agent.inbox?.nextStep ?? [], agent.inbox?.nextTurn ?? []]) {
        if (list.some(msg => msg?.id === requestId || msg?.source?.rpcId === requestId)) return 'inbox'
      }
      const kind = inspectEvents(agent.session?.snapshotEvents?.())
      // A claim is evidence only while its turn is actually consuming: a turn
      // that died mid-claim — crash or cancel before the user/message write —
      // leaves the claimed marker on the event tail forever, and trusting it
      // would re-create exactly the phantom this re-derivation exists to kill.
      if (kind === 'claimed' && agent.status !== 'running') return undefined
      return kind
    }
    const session = ctx.sessions?.get?.(sid)
    if (session !== undefined) {
      const kind = inspectEvents(session.snapshotEvents?.())
      return kind === 'claimed' ? undefined : kind
    }
    return undefined
  }
  const liveAdmissionEvidence = (sid, requestId) => liveAdmissionKind(sid, requestId) !== undefined ? true : undefined

  const normalizeBurnedTurnError = (raw) => {
    if (raw === null || raw === undefined) return undefined
    if (typeof raw === 'string') {
      const cleaned = cleanText(raw.trim(), { redact: rt.redactSecrets, maxLength: 500 }).trim()
      return cleaned === '' ? undefined : { message: cleaned }
    }
    if (typeof raw !== 'object') return undefined
    let code = typeof raw.code === 'string' && raw.code.trim() !== '' ? raw.code.trim() : undefined
    const rawMsg = typeof raw.message === 'string' ? raw.message.trim() : ''
    const authLike = code === 'AUTH' || code === 'HTTP_401' || code === 'HTTP_403'
      || raw.status === 401 || raw.status === 403
    if (authLike && (code === undefined || code === 'UNKNOWN' || code === 'HTTP_401' || code === 'HTTP_403')) {
      code = 'AUTH'
    }
    const message = authLike || rawMsg === ''
      ? undefined
      : cleanText(rawMsg, { redact: rt.redactSecrets, maxLength: 500 }).trim() || undefined
    if (code === undefined && message === undefined) return undefined
    return {
      ...(code !== undefined ? { code } : {}),
      ...(message !== undefined ? { message } : {}),
    }
  }

  const promptBurnedInEvents = (events, requestId, { running = false, includeCompletedRoomClaims = false, isRoomClaimCancelled } = {}) => {
    if (!Array.isArray(events) || typeof requestId !== 'string' || requestId === '') return { burned: false }
    const matches = msg => msg?.id === requestId || msg?.source?.rpcId === requestId
    const pending = { __proto__: null, 'next-turn': [], 'next-step': [] }
    const turnClaimed = []
    const recoverableAborted = []
    const dropFrom = (list, id) => {
      if (id === undefined) return
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].inboxId === id || list[i].rpcId === id) list.splice(i, 1)
      }
    }
    let everInserted = false
    let hasUserMessage = false
    let claimedInTurn = false
    let completedRoomClaim = false
    let turnError
    for (const ev of events) {
      if (ev?.type === 'turn/end') {
        if (claimedInTurn) {
          turnError = ev.data?.reason?.kind === 'error'
            ? (normalizeBurnedTurnError(ev.data.reason.error ?? ev.data.reason.failure) ?? {})
            : undefined
          claimedInTurn = false
        }
        if (includeCompletedRoomClaims && ev.data?.reason?.kind === 'completed') {
          for (const { inboxId, rpcId } of turnClaimed) {
            if (inboxId === requestId || rpcId === requestId) completedRoomClaim = true
            dropFrom(recoverableAborted, inboxId)
            dropFrom(recoverableAborted, rpcId)
          }
        } else if (includeCompletedRoomClaims && isStoppedAbortTurnEnd(ev)) {
          for (const { inboxId, rpcId } of turnClaimed) {
            if (typeof isRoomClaimCancelled === 'function' && isRoomClaimCancelled({ inboxId, rpcId }) === true) continue
            if (hasUserMessage && (inboxId === requestId || rpcId === requestId)) continue
            dropFrom(recoverableAborted, inboxId)
            dropFrom(recoverableAborted, rpcId)
            recoverableAborted.push({ inboxId, rpcId })
          }
        }
        turnClaimed.length = 0
        continue
      }
      if (ev?.type === 'user/message') {
        for (const id of [ev.data?.id, ev.data?.message?.id, ev.data?.source?.rpcId]) {
          if (id === undefined) continue
          if (id === requestId) {
            hasUserMessage = true
            claimedInTurn = false
            turnError = undefined
          }
          dropFrom(recoverableAborted, id)
          dropFrom(turnClaimed, id)
        }
      } else if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        const inbox = pending[ev.data.target]
        if (inbox !== undefined) {
          const start = ev.data.start
          const removedCount = ev.data.removedCount ?? 0
          const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
          if (Number.isSafeInteger(start) && start >= 0 && start <= inbox.length
            && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= inbox.length) {
            const removed = inbox.splice(start, removedCount, ...inserted)
            for (const msg of inserted) {
              if (matches(msg)) {
                everInserted = true
                claimedInTurn = false
                turnError = undefined
              }
              if (msg?.source?.kind === 'user') {
                dropFrom(recoverableAborted, msg?.id)
                dropFrom(recoverableAborted, msg?.source?.rpcId)
              }
            }
            if (inserted.length === 0 && ev.data.outcome !== 'canceled') {
              for (const msg of removed) {
                if (matches(msg)) claimedInTurn = true
                if (includeCompletedRoomClaims && msg?.source?.kind === 'user') {
                  const inboxId = msg?.id !== undefined ? msg.id : undefined
                  const rpcId = msg?.source?.rpcId !== undefined ? msg.source.rpcId : undefined
                  if (inboxId !== undefined || rpcId !== undefined) turnClaimed.push({ inboxId, rpcId })
                }
              }
            }
          }
        }
      }
    }
    const pendingInInbox = pending['next-turn'].some(matches) || pending['next-step'].some(matches)
    const abortedStoppedRoomClaim = !hasUserMessage && !pendingInInbox
      && recoverableAborted.some(entry => entry.inboxId === requestId || entry.rpcId === requestId)
    if (!everInserted || hasUserMessage || pendingInInbox || (running && claimedInTurn)
      || completedRoomClaim || abortedStoppedRoomClaim) {
      return { burned: false }
    }
    return { burned: true, ...(turnError !== undefined ? { turnError } : {}) }
  }

  const inspectBurnedPrompt = async (sid, requestId, { checkCold = false, freshAttempt = false, ref } = {}) => {
    if (typeof sid !== 'string' || sid === '' || typeof requestId !== 'string' || requestId === '') {
      return { burned: false }
    }
    // Burned-prompt recovery is a DM contract. Room sessions keep DSH
    // hasPromptRequest plus cancel tombstones so same-ID retries stay no-ops
    // or bot/unavailable instead of minting a replacement rpcId.
    if (isRoomSessionId(sid)) return { burned: false }
    const agent = ctx.get?.('agents')?.get?.(sid)
    if (agent !== undefined) {
      for (const list of [agent.inbox?.nextStep ?? [], agent.inbox?.nextTurn ?? []]) {
        if (list.some(msg => msg?.id === requestId || msg?.source?.rpcId === requestId)) {
          return { burned: false }
        }
      }
    }
    const session = agent?.session ?? ctx.sessions?.get?.(sid)
    if (session !== undefined) {
      const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : undefined
      return promptBurnedInEvents(events, requestId, {
        running: agent?.status === 'running',
        includeCompletedRoomClaims: canTrustCompletedRoomClaims(sid),
        isRoomClaimCancelled: roomClaimCancelChecker(sid),
      })
    }
    if (!checkCold || typeof rt.readSessionEvidence !== 'function') return { burned: false }
    if (freshAttempt === true
      && !requestId.startsWith('im:')
      && !requestId.startsWith('api:')) {
      const ownerKey = ownerKeyOf(logicalOwnerOf(sid) ?? logicalOwnerOf(ref))
      const indexHealthy = await ensureDurableSendIndexLoaded()
      if (indexHealthy
        && durableSendIndexComplete
        && ownerKey !== undefined
        && !(durableSendIndex.get(ownerKey)?.get(requestId)?.size > 0)) {
        return { burned: false }
      }
    }
    try {
      const read = await rt.readSessionEvidence(sid, AbortSignal.timeout(HISTORY_TIMEOUT_MS), { preferPersisted: true })
      if (read?.status !== 'ok') return { burned: false }
      return promptBurnedInEvents(read.events, requestId, {
        running: false,
        includeCompletedRoomClaims: canTrustCompletedRoomClaims(sid),
        isRoomClaimCancelled: roomClaimCancelChecker(sid),
      })
    } catch {
      return { burned: false }
    }
  }

  const reissueScopeKey = (sid) => ownerKeyOf(logicalOwnerOf(sid)) ?? (typeof sid === 'string' && sid !== '' ? sid : undefined)

  const noteReissuedPrompt = (sid, fromRpcId, toRpcId) => {
    const scope = reissueScopeKey(sid)
    if (scope === undefined || typeof fromRpcId !== 'string' || fromRpcId === ''
      || typeof toRpcId !== 'string' || toRpcId === '' || fromRpcId === toRpcId) return
    let map = reissuedRpcIds.get(scope)
    if (map === undefined) {
      map = new Map()
    }
    touchMapEntry(reissuedRpcIds, scope, map)
    evictMapToLimit(reissuedRpcIds, MAX_ADMITTED_OWNERS)
    map.delete(fromRpcId)
    map.set(fromRpcId, toRpcId)
    evictMapToLimit(map, MAX_REISSUED_RPC_IDS)
  }

  const resolveReissuedRpcId = async (ownerKey, sid, requestId) => {
    await ensureDurableSendIndexLoaded()
    const scopes = []
    if (ownerKey !== undefined) scopes.push(ownerKey)
    if (typeof sid === 'string' && sid !== '' && sid !== ownerKey) scopes.push(sid)
    if (scopes.length === 0) return requestId
    let current = requestId
    let diskForward = null
    const seen = new Set()
    while (current !== undefined && !seen.has(current)) {
      seen.add(current)
      let next
      for (const scope of scopes) {
        next = durableReissuedRpcIds.get(scope)?.get(current) ?? reissuedRpcIds.get(scope)?.get(current)
        if (next !== undefined) break
      }
      if (next === undefined
        && !durableReissueAliasesCoversDisk
        && ownerKey !== undefined
        && sendAdmissionsPath !== undefined
        && !current.startsWith('im:')
        && !current.startsWith('api:')
        && (!durableSendIndexCoversDisk || durableSendIndex.get(ownerKey)?.has(current) === true)) {
        if (diskForward === null) {
          diskForward = await lookupRetainedReissueForwardAsync(ownerKey, current)
        }
        next = diskForward.get(current)
      }
      if (next === undefined) break
      current = next
    }
    return current
  }

  const collectReissuedSourceIds = (sid, rpcId) => {
    const ids = []
    if (typeof rpcId !== 'string' || rpcId === '') return ids
    loadDurableSendIndexSync()
    const ownerKey = reissueScopeKey(sid)
    const scopes = []
    if (ownerKey !== undefined) scopes.push(ownerKey)
    if (typeof sid === 'string' && sid !== '' && sid !== ownerKey) scopes.push(sid)
    const reverse = new Map()
    for (const scope of scopes) {
      for (const map of [reissuedRpcIds.get(scope), durableReissuedRpcIds.get(scope)]) {
        if (map === undefined) continue
        for (const [from, to] of map) {
          if (typeof from === 'string' && from !== '' && typeof to === 'string' && to !== '') reverse.set(to, from)
        }
      }
    }
    const durableOwnerKey = typeof ownerKey === 'string' && (ownerKey.startsWith('bot:') || ownerKey.startsWith('room:'))
      ? ownerKey
      : undefined
    let diskReverse = null
    const seen = new Set()
    let current = rpcId
    while (typeof current === 'string' && current !== '' && !seen.has(current)) {
      seen.add(current)
      ids.push(current)
      let prev = reverse.get(current)
      if (prev === undefined
        && !durableReissueAliasesCoversDisk
        && durableOwnerKey !== undefined
        && sendAdmissionsPath !== undefined
        && !current.startsWith('im:')
        && !current.startsWith('api:')
        && (!durableSendIndexCoversDisk || durableSendIndex.get(durableOwnerKey)?.has(current) === true)) {
        if (diskReverse === null) {
          diskReverse = lookupRetainedReissueReverseSync(durableOwnerKey, current)
        }
        prev = diskReverse.get(current)
      }
      current = prev
    }
    return ids
  }

  // The fiber may be disposing before this module's own disposer ran.
  const hostStopped = () => disposed || ctx.fiber?.uid === null

  const waitForClaimedAdmission = (sessionId, agent, requestId, holdsRequest, timeoutMs = SEND_CONFIRM_CLAIM_WAIT_MS, signal) => {
    if (holdsRequest()) return Promise.resolve(true)
    if (hostStopped() || signal?.aborted === true || !isClaimedInTurn(agent, requestId)) return Promise.resolve(false)
    if (typeof ctx.on !== 'function') return Promise.resolve(false)
    return new Promise((resolve) => {
      let settled = false
      let timer
      const offs = []
      const finish = (ok) => {
        if (settled) return
        settled = true
        activeAdmissionWaiters.delete(onHostDispose)
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        for (const off of offs.splice(0)) {
          try { off?.() } catch {}
        }
        resolve(ok)
      }
      const onHostDispose = () => finish(holdsRequest())
      const onAbort = () => finish(holdsRequest())
      const check = () => {
        if (holdsRequest()) return finish(true)
        if (hostStopped() || !isClaimedInTurn(agent, requestId)) return finish(false)
      }
      // A context that is being disposed refuses new listeners: answer now, before
      // any timer exists.
      try {
        offs.push(ctx.on('session/event', (evSession, ev) => {
          if (evSession?.id !== sessionId) return
          if (ev?.type === 'user/message' || ev?.type === 'turn/end' || ev?.type === 'agent/inbox/spliced') check()
        }))
        offs.push(ctx.on('agent/disposed', (ev) => {
          const disposedAgent = ev?.agent ?? ev
          if ((disposedAgent?.id ?? disposedAgent?.session?.id) === sessionId) finish(holdsRequest())
        }))
      } catch {
        finish(holdsRequest())
        return
      }
      activeAdmissionWaiters.add(onHostDispose)
      signal?.addEventListener?.('abort', onAbort, { once: true })
      // Keep the bounded timeout ref'd while waiting; host dispose cancels it immediately.
      const clampedTimeoutMs = Number.isFinite(timeoutMs) ? Math.min(Math.max(0, timeoutMs), MAX_TIMER_MS) : 0
      timer = setTimeout(() => finish(holdsRequest()), clampedTimeoutMs)
      check()
    })
  }

  const userMessageHoldsRpc = (sessionId, requestId) => {
    if (typeof sessionId !== 'string' || sessionId === '' || requestId === undefined) return false
    const agent = ctx.get?.('agents')?.get?.(sessionId)
    const events = agent?.session?.snapshotEvents?.()
    if (!Array.isArray(events)) return false
    return classifyAdmittedEvidence(events, {
      includeCompletedRoomClaims: canTrustCompletedRoomClaims(sessionId),
      isRoomClaimCancelled: roomClaimCancelChecker(sessionId),
    }).userMessages.has(requestId)
  }

  const inboxHoldsRpc = (agent, requestId) => {
    if (requestId === undefined || agent === undefined) return false
    for (const list of [agent.inbox?.nextStep ?? [], agent.inbox?.nextTurn ?? []]) {
      if (list.some(msg => msg?.id === requestId || msg?.source?.rpcId === requestId)) return true
    }
    return false
  }

  // Inbox enqueue and agent/inbox flush are not a user/message receipt. Resume
  // must wait for the append-only transcript write (or a failed turn) before
  // broadcasting send-confirmed, otherwise FailedSendBar clears on a lost retry.
  const waitForUserMessagePersisted = async (sessionId, requestId, timeoutMs = SEND_CONFIRM_CLAIM_WAIT_MS, signal) => {
    const holds = () => userMessageHoldsRpc(sessionId, requestId)
    const agentOf = () => ctx.get?.('agents')?.get?.(sessionId)
    const inFlight = () => {
      const agent = agentOf()
      return inboxHoldsRpc(agent, requestId) || isClaimedInTurn(agent, requestId)
    }
    const flushThenHolds = async () => {
      if (!holds()) return false
      const session = agentOf()?.session ?? ctx.sessions?.get?.(sessionId)
      if (session === undefined || typeof ctx.sessions?.flush !== 'function') return holds()
      try {
        const flushed = await ctx.sessions.flush(session)
        if (flushed === false) return false
      } catch {
        return false
      }
      return holds()
    }
    if (holds()) return flushThenHolds()
    if (!inFlight()) return false
    if (hostStopped() || signal?.aborted === true) return false
    if (typeof ctx.on !== 'function') return flushThenHolds()
    const landed = await new Promise((resolve) => {
      let settled = false
      let timer
      let sawInFlight = inFlight()
      const offs = []
      const finish = (ok) => {
        if (settled) return
        settled = true
        activeAdmissionWaiters.delete(onHostDispose)
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        for (const off of offs.splice(0)) {
          try { off?.() } catch {}
        }
        resolve(ok)
      }
      const onHostDispose = () => finish(holds())
      const onAbort = () => finish(holds())
      const check = () => {
        if (holds()) return finish(true)
        if (hostStopped()) return finish(false)
        if (inFlight()) sawInFlight = true
      }
      try {
        offs.push(ctx.on('session/event', (evSession, ev) => {
          if (evSession?.id !== sessionId) return
          if (ev?.type === 'user/message') {
            check()
            return
          }
          if (ev?.type === 'agent/inbox/spliced') {
            check()
            return
          }
          if (ev?.type === 'turn/end') {
            if (holds()) return finish(true)
            if (sawInFlight && !inFlight()) return finish(false)
          }
        }))
        offs.push(ctx.on('agent/disposed', (ev) => {
          const disposedAgent = ev?.agent ?? ev
          if ((disposedAgent?.id ?? disposedAgent?.session?.id) === sessionId) finish(holds())
        }))
      } catch {
        finish(holds())
        return
      }
      activeAdmissionWaiters.add(onHostDispose)
      signal?.addEventListener?.('abort', onAbort, { once: true })
      const clampedTimeoutMs = Number.isFinite(timeoutMs) ? Math.min(Math.max(0, timeoutMs), MAX_TIMER_MS) : 0
      timer = setTimeout(() => finish(holds()), clampedTimeoutMs)
      check()
    })
    if (landed !== true) return false
    return flushThenHolds()
  }

  // Waits for `ctx.sessions.flush(session)` without outliving `deadline`, `signal`
  // or host disposal. A late rejection on the underlying flush is absorbed so an
  // aborted or timed-out caller never leaves an unhandled rejection behind; a late
  // resolution (including one whose microtask runs after `deadline` before the timer
  // callback fires) does not flip the fail-closed result back to durable.
  const waitForFlushSettlement = (session, deadline, signal) => {
    if (hostStopped()) return Promise.resolve({ status: 'disposed' })
    if (signal?.aborted === true) return Promise.resolve({ status: 'aborted' })
    if (deadline - Date.now() <= 0) return Promise.resolve({ status: 'timeout' })
    let flushPromise
    try {
      flushPromise = Promise.resolve(ctx.sessions.flush(session))
    } catch (error) {
      return Promise.resolve({ status: 'threw', error })
    }
    if (hostStopped()) {
      flushPromise.catch(() => {})
      return Promise.resolve({ status: 'disposed' })
    }
    if (signal?.aborted === true) {
      flushPromise.catch(() => {})
      return Promise.resolve({ status: 'aborted' })
    }
    const timerDelayMs = deadline - Date.now()
    if (timerDelayMs <= 0) {
      flushPromise.catch(() => {})
      return Promise.resolve({ status: 'timeout' })
    }
    return new Promise((resolve) => {
      let settled = false
      let timer
      const finish = (result) => {
        if (settled) return
        settled = true
        activeAdmissionWaiters.delete(onHostDispose)
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        resolve(result)
      }
      const onHostDispose = () => finish({ status: 'disposed' })
      const onAbort = () => finish({ status: 'aborted' })
      activeAdmissionWaiters.add(onHostDispose)
      signal?.addEventListener?.('abort', onAbort, { once: true })
      // Keep the bounded timeout ref'd while waiting; host dispose cancels it immediately.
      timer = setTimeout(() => finish({ status: 'timeout' }), Math.min(timerDelayMs, MAX_TIMER_MS))
      flushPromise.then(
        (flushed) => {
          if (hostStopped()) finish({ status: 'disposed' })
          else if (signal?.aborted === true) finish({ status: 'aborted' })
          else if (Date.now() >= deadline) finish({ status: 'timeout' })
          else finish({ status: 'done', flushed })
        },
        (error) => {
          if (hostStopped()) finish({ status: 'disposed' })
          else if (signal?.aborted === true) finish({ status: 'aborted' })
          else if (Date.now() >= deadline) finish({ status: 'timeout' })
          else finish({ status: 'threw', error })
        },
      )
    })
  }

  // Replays the inbox splices of `events`: whether `requestId` is still pending at
  // the end, and whether a splice at or after index `fromIndex` removed or inserted
  // it (a claim, cancel, park, in-place replace or reorder). A splice the replay
  // cannot apply leaves the inbox unknown, so it counts as a change.
  const pendingStateOf = (events, requestId, fromIndex = Infinity) => {
    const pending = { __proto__: null, 'next-turn': [], 'next-step': [] }
    const matches = msg => msg?.id === requestId || msg?.source?.rpcId === requestId
    const unknown = { pending: false, changedSince: true }
    let changedSince = false
    if (!Array.isArray(events)) return { pending: false, changedSince: false }
    for (let index = 0; index < events.length; index += 1) {
      const ev = events[index]
      if (ev?.type !== 'agent/inbox/spliced') continue
      if (ev.data === null || typeof ev.data !== 'object') return unknown
      if (ev.data.target === 'note') continue
      const inbox = pending[ev.data.target]
      if (inbox === undefined) return unknown
      const start = ev.data.start
      const removedCount = ev.data.removedCount ?? 0
      if (ev.data.inserted !== undefined && !Array.isArray(ev.data.inserted)) return unknown
      const inserted = ev.data.inserted ?? []
      if (!Number.isSafeInteger(start) || start < 0 || start > inbox.length
        || !Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > inbox.length) return unknown
      const removed = inbox.splice(start, removedCount, ...inserted)
      if (index >= fromIndex && (removed.some(matches) || inserted.some(matches))) changedSince = true
    }
    return { pending: pending['next-turn'].some(matches) || pending['next-step'].some(matches), changedSince }
  }

  // Proves that `requestId` is on disk in `sessionId`: an append-only user/message,
  // or an inbox entry that stayed pending across a completed flush. A claimed entry
  // proves nothing until its step logs it (a crash in between loses it), so the
  // check waits for that step and its flush up to `claimWaitMs` in total. `trace`
  // receives why a check failed; it never carries message content.
  const confirmSessionFlushed = async (sessionId, requestId, { claimWaitMs = SEND_CONFIRM_CLAIM_WAIT_MS, signal, trace } = {}) => {
    const startedAt = Date.now()
    const boundedWaitMs = Number.isFinite(claimWaitMs) ? Math.min(Math.max(0, claimWaitMs), MAX_TIMER_MS) : 0
    const claimDeadline = startedAt + boundedWaitMs
    const unproven = (reason, extra) => {
      if (trace !== undefined) {
        delete trace.errorCode
        delete trace.waitedMs
        Object.assign(trace, { reason, sessionId, ...extra })
      }
      return false
    }
    const threw = (error) => {
      const errorCode = safeSendConfirmErrorCode(error)
      if (trace === undefined) rt.warn?.('ds-bot: the save check for a message on %s failed: %s', sessionId, errorCode)
      return unproven('flush-threw', { errorCode })
    }
    if (typeof sessionId !== 'string' || sessionId === '') return unproven('no-session')
    const owner = logicalOwnerOf(sessionId)
    const hasPersistedRoomLedger = () => {
      if (owner?.roomId === undefined || typeof requestId !== 'string' || requestId.trim() === '') return false
      if (rt.findRoomLedgerRpc?.(owner.roomId, requestId)?.persisted !== true) return false
      noteAdmittedRpc(sessionId, requestId, { durable: true, userMessage: true })
      return true
    }
    if (hasPersistedRoomLedger()) return true
    if (typeof ctx.sessions?.flush !== 'function') return unproven('no-flush')
    const agent = ctx.get?.('agents')?.get?.(sessionId)
    const session = agent?.session ?? ctx.sessions?.get?.(sessionId)
    if (session === undefined) return unproven('session-missing')
    const flushOnce = async () => {
      const outcome = await waitForFlushSettlement(session, claimDeadline, signal)
      if (outcome.status === 'done') {
        return outcome.flushed === true ? true : unproven('flush-false')
      }
      if (outcome.status === 'threw') return threw(outcome.error)
      const waitedMs = Date.now() - startedAt
      if (outcome.status === 'timeout') return unproven('flush-timeout', { waitedMs })
      return unproven(outcome.status, { waitedMs })
    }
    const canVerifyAdmission = requestId !== undefined && typeof session.snapshotEvents === 'function'
    if (!canVerifyAdmission) {
      if (!await flushOnce()) return hasPersistedRoomLedger()
      if (requestId !== undefined) {
        noteSessionRpcDurability(sessionId, requestId, { durable: true })
        noteLogicalAdmittedRpc(sessionId, requestId, { durable: true })
      }
      return true
    }
    const hasUserMessageIn = events => events.some(
      ev => ev?.type === 'user/message' && (
        ev.data?.id === requestId
        || ev.data?.message?.id === requestId
        || ev.data?.source?.rpcId === requestId
      ),
    )
    const roomClaimInfoIn = (events) => {
      if (!canTrustCompletedRoomClaims(sessionId)) return { completed: false, abortedStopped: false }
      const classified = classifyAdmittedEvidence(events, {
        includeCompletedRoomClaims: true,
        isRoomClaimCancelled: roomClaimCancelChecker(sessionId),
      })
      return {
        completed: classified.completedClaims.has(requestId),
        abortedStopped: classified.abortedStoppedClaims.has(requestId),
      }
    }
    const hasUserMessageNow = () => hasUserMessageIn(session.snapshotEvents?.() ?? [])
    // Inbox-only evidence acks durable only while the part is still live: if a part
    // switch committed while `flush()` was awaiting, this session is now a retired
    // past part whose pending inbox will never be consumed again. An unconsumed
    // inbox entry stranded there is being forwarded onto the replacement part by
    // parts.js (or may be lost if that handoff failed), so the caller must fall
    // through to replacement confirmation instead of trusting this part.
    const supersededWithInboxOnlyEvidence = () => !hasUserMessageNow() && isSupersededPart(sessionId)
    const stopReason = () => (hostStopped() ? 'disposed' : signal?.aborted === true ? 'aborted' : undefined)
    try {
      for (let pass = 0; pass < 4; pass += 1) {
        if (hasPersistedRoomLedger()) return true
        if (stopReason() !== undefined) return unproven(stopReason(), { waitedMs: Date.now() - startedAt })
        let before = session.snapshotEvents?.() ?? []
        let hadUserMessageBeforeFlush = hasUserMessageIn(before)
        const roomClaimBeforeFlush = hadUserMessageBeforeFlush ? { completed: false, abortedStopped: false } : roomClaimInfoIn(before)
        const hadCompletedRoomClaimBeforeFlush = roomClaimBeforeFlush.completed
        const hadAbortedStoppedRoomClaimBeforeFlush = !hadCompletedRoomClaimBeforeFlush && roomClaimBeforeFlush.abortedStopped
        const hadPendingBeforeFlush = !hadUserMessageBeforeFlush && !hadCompletedRoomClaimBeforeFlush && !hadAbortedStoppedRoomClaimBeforeFlush
          && pendingStateOf(before, requestId).pending
        if (!hadUserMessageBeforeFlush && !hadCompletedRoomClaimBeforeFlush && !hadAbortedStoppedRoomClaimBeforeFlush && !hadPendingBeforeFlush) {
          if (hasPersistedRoomLedger()) return true
          if (agent === undefined || !isClaimedInTurn(agent, requestId)) return unproven('no-evidence')
          // The step that claimed it logs it only after every pre-step hook ran:
          // compaction, or a part switch deciding to move on, can take far longer
          // than an ordinary step. Every pass draws on the same wait.
          const waitMs = claimDeadline - Date.now()
          if (waitMs > 0) await waitForClaimedAdmission(sessionId, agent, requestId, hasUserMessageNow, waitMs, signal)
          if (hasPersistedRoomLedger()) return true
          before = session.snapshotEvents?.() ?? []
          hadUserMessageBeforeFlush = hasUserMessageIn(before)
          if (!hadUserMessageBeforeFlush) {
            const waitedMs = Date.now() - startedAt
            if (stopReason() !== undefined) return unproven(stopReason(), { waitedMs })
            // A part switch parks what the step claimed back in this inbox; the
            // next pass proves that entry like any other pending one.
            if (pendingStateOf(before, requestId).pending) continue
            if (isClaimedInTurn(agent, requestId)) return unproven('claim-timeout', { waitedMs })
            return unproven('claim-ended', { waitedMs })
          }
        }
        const beforeLen = before.length
        if (!await flushOnce()) return hasPersistedRoomLedger()
        if (hadUserMessageBeforeFlush) {
          noteSessionRpcDurability(sessionId, requestId, { durable: true, userMessage: true })
          noteLogicalAdmittedRpc(sessionId, requestId, { durable: true, userMessage: true })
          return true
        }
        if (hadCompletedRoomClaimBeforeFlush) {
          if (supersededWithInboxOnlyEvidence()) return unproven('superseded')
          noteSessionRpcDurability(sessionId, requestId, { durable: true, userMessage: false })
          noteLogicalAdmittedRpc(sessionId, requestId, { durable: true, userMessage: false })
          return true
        }
        if (hadAbortedStoppedRoomClaimBeforeFlush) {
          if (supersededWithInboxOnlyEvidence()) return unproven('superseded')
          if (rt.isRoomIdentityCancelled?.(sessionId, { rpcId: requestId, persistedOnly: true }) === true) {
            return hasPersistedRoomLedger() ? true : unproven('cancelled')
          }
          // Do not permanently cache `durable: true` for a stopped-aborted unlanded claim so
          // a subsequent durable cancel record is always observed on later scans.
          return true
        }
        if (hasPersistedRoomLedger()) return true
        const after = session.snapshotEvents?.() ?? []
        // Logged while the flush ran: flush the receipt itself (one bounded final
        // receipt flush if we already reached the last pass).
        if (hasUserMessageIn(after)) {
          if (pass < 3) continue
          if (!await flushOnce()) return hasPersistedRoomLedger()
          noteSessionRpcDurability(sessionId, requestId, { durable: true, userMessage: true })
          noteLogicalAdmittedRpc(sessionId, requestId, { durable: true, userMessage: true })
          return true
        }
        if (after.length < beforeLen) continue
        // Every state on disk now is a prefix of `after` at least `beforeLen` long.
        // If the entry stayed pending through all of them, any crash keeps it.
        // Splices of other messages do not matter; a claim, park or removal of
        // this one does.
        const { pending, changedSince } = pendingStateOf(after, requestId, beforeLen)
        if (pending && !changedSince) {
          if (supersededWithInboxOnlyEvidence()) return unproven('superseded')
          noteSessionRpcDurability(sessionId, requestId, { durable: true, userMessage: false })
          noteLogicalAdmittedRpc(sessionId, requestId, { durable: true, userMessage: false })
          return true
        }
      }
      return hasPersistedRoomLedger() ? true : unproven('inbox-churn')
    } catch (error) {
      return hasPersistedRoomLedger() ? true : threw(error)
    }
  }

  const findLiveAdmittedSession = (requestId, ownerKey) => {
    for (const [sid, set] of admittedRpcIds) {
      if (!set.has(requestId)) continue
      if (ownerKey !== undefined && ownerKeyOf(logicalOwnerOf(sid)) !== ownerKey) continue
      return sid
    }
    return undefined
  }

  const findAdmittedForSend = async ({ ref, refs, sessionId, requestId, callerSupplied = true, freshAttempt = false, targetOnly = false, includeMemberSegments = false } = {}) => {
    if (requestId === undefined) return { admitted: false }
    const owner = logicalOwnerOf(sessionId) ?? logicalOwnerOf(ref)
    const ownerKey = ownerKeyOf(owner)
    const roomLedgerAdmission = (roomId) => {
      if (typeof roomId !== 'string' || roomId === '' || typeof rt.findRoomLedgerRpc !== 'function') return undefined
      const hit = rt.findRoomLedgerRpc(roomId, requestId)
      if (hit?.found !== true) return undefined
      const room = rt.roomOf(roomId)
      const sid = (room !== undefined ? rt.sessionOfRoom?.(room) : undefined) ?? sessionId
      if (hit.persisted === true) {
        if (typeof sid === 'string' && sid !== '') {
          noteAdmittedRpc(sid, requestId, { durable: true, userMessage: true })
        }
        return { admitted: true, sessionId: sid, durable: true, userMessage: true }
      }
      if (typeof sid === 'string' && sid !== '') {
        noteAdmittedRpc(sid, requestId, { durable: false, userMessage: false })
      }
      return { admitted: true, sessionId: sid, durable: false, userMessage: false }
    }
    const hitResult = (hit, key) => {
      const sid = hit.durableSessionId ?? hit.sessionId ?? findLiveAdmittedSession(requestId, key)
      // Only an append-only user/message receipt is permanent admission
      // evidence. Every other cached hit descends from volatile inbox state —
      // the message can be claimed and cancelled before its user/message
      // write, or discarded outright, long after the cache entry was made —
      // so the hit is re-verified against the live session's event tail
      // before it may report anything. A hit that can no longer be verified
      // is dropped from the cache and the scan falls through to re-deriving
      // the admission honestly instead of repeating a phantom forever.
      let liveKind = 'userMessage'
      if (hit.userMessage !== true) {
        liveKind = liveAdmissionKind(sid, requestId)
        if (liveKind === undefined) {
          dropAdmittedRpc(sid, requestId)
          return undefined
        }
      }
      // A cached durability proof is only valid while its owning part has not
      // been superseded by a part switch — and only while the evidence behind
      // it is still the durable kind. The proof was earned by an inbox entry
      // flushed while it sat pending; once the in-flight turn CLAIMED that
      // entry, the flush no longer proves anything: the turn can still die
      // before its user/message write, and a cancellation then loses the
      // message entirely. A claim must therefore always read `durable: false`
      // — only the append-only user/message receipt and the still-pending
      // inbox entry may keep reporting the durability they actually have.
      const durable = hit.durable === true
        && liveKind !== 'claimed'
        && (hit.userMessage === true || (typeof sid === 'string' && !isSupersededPart(sid)))
      if (!durable) {
        const hitRoomId = (typeof key === 'string' && key.startsWith('room:'))
          ? key.slice(5)
          : (logicalOwnerOf(sid)?.roomId ?? owner?.roomId)
        const ledgerHit = roomLedgerAdmission(hitRoomId)
        if (ledgerHit?.durable === true) return ledgerHit
      }
      return {
        admitted: true,
        sessionId: sid,
        durable,
        userMessage: hit.userMessage === true,
      }
    }
    if (ownerKey !== undefined) {
      const logical = admittedLogicalRpcIds.get(ownerKey)
      const hit = logical?.get(requestId)
      if (hit !== undefined) {
        touchMapEntry(admittedLogicalRpcIds, ownerKey, logical)
        const result = hitResult(hit, ownerKey)
        if (result !== undefined) return result
      }
    }
    const isImRequest = typeof requestId === 'string' && requestId.startsWith('im:')
    if (isImRequest && !targetOnly) {
      for (const [key, map] of admittedLogicalRpcIds.entries()) {
        const hit = map.get(requestId)
        if (hit !== undefined) {
          const result = hitResult(hit, key)
          if (result !== undefined) return result
        }
      }
    }
    if (Array.isArray(refs) && refs.length > 0) {
      for (const extraRef of refs) {
        const extraKey = ownerKeyOf(logicalOwnerOf(extraRef))
        if (extraKey === undefined) continue
        const hit = admittedLogicalRpcIds.get(extraKey)?.get(requestId)
        if (hit !== undefined) {
          const result = hitResult(hit, extraKey)
          if (result !== undefined) return result
        }
      }
    }

    // `scoped` marks candidates inside the caller's target scope (the session,
    // its owning Bot/room history, and explicit refs). The team-wide dedupe
    // sweep for `im:` receipts adds candidates OUTSIDE that scope: a read
    // failure there — one unrelated Bot's corrupt archive — must never throw
    // back into a healthy chat's delivery, while a failure inside the scope
    // still fails closed because a duplicate there can never be ruled out.
    const candidates = new Map() // sid -> { immutable: boolean, scoped: boolean }
    const candidateRoomIds = new Set()
    const addCandidate = (sid, immutable = false, scoped = true) => {
      if (typeof sid !== 'string' || sid === '') return
      const existing = candidates.get(sid)
      if (existing === undefined) candidates.set(sid, { immutable, scoped })
      else {
        if (immutable) existing.immutable = true
        if (scoped) existing.scoped = true
      }
    }
    const addBotCandidates = (bot, scoped = true) => {
      if (bot === undefined) return
      addCandidate(rt.chatOf(bot.id), false, scoped)
      for (const seg of [...(bot.segments ?? [])].reverse().slice(0, 6)) {
        addCandidate(seg?.sessionId, true, scoped)
      }
    }
    const addRoomCandidates = (room, scoped = true) => {
      if (room === undefined) return
      candidateRoomIds.add(room.id)
      addCandidate(rt.sessionOfRoom?.(room), false, scoped)
      if (Array.isArray(room?.parts)) {
        for (const part of [...room.parts].reverse().slice(0, 4)) {
          addCandidate(typeof part === 'string' ? part : part?.sessionId, true, scoped)
        }
      }
      // `room.segments` is keyed by member botId (`{ [botId]: Segment[] }`) and stores each
      // member's private group-working segments, never room-level user `source.rpcId`s.
      // Ordinary room sends skip member segments; IM stale card-action receipt lookups opt in
      // via `includeMemberSegments: true` because answers to a group member's question card are
      // recorded on that member's group session (and move to `room.segments[botId]` on rotation).
      if (Array.isArray(room?.segments)) {
        for (const seg of [...room.segments].reverse().slice(0, 4)) {
          addCandidate(seg?.sessionId, true, scoped)
        }
      } else if (includeMemberSegments && room?.segments !== null && typeof room?.segments === 'object') {
        if (room?.sessions !== null && typeof room?.sessions === 'object') {
          for (const memberSid of Object.values(room.sessions)) {
            addCandidate(memberSid, false, scoped)
          }
        }
        for (const list of Object.values(room.segments)) {
          if (!Array.isArray(list)) continue
          for (const seg of [...list].reverse().slice(0, 4)) {
            addCandidate(seg?.sessionId, true, scoped)
          }
        }
      } else if (includeMemberSegments && room?.sessions !== null && typeof room?.sessions === 'object') {
        for (const memberSid of Object.values(room.sessions)) {
          addCandidate(memberSid, false, scoped)
        }
      }
    }
    addCandidate(sessionId, false)
    if (ref !== undefined && rt.botOf(ref) === undefined && rt.roomOf(ref) === undefined) addCandidate(ref, false)
    if (owner?.botId !== undefined) addBotCandidates(rt.botOf(owner.botId))
    else if (owner?.roomId !== undefined) addRoomCandidates(rt.roomOf(owner.roomId))
    if (Array.isArray(refs) && refs.length > 0) {
      for (const extraRef of refs) {
        const extraOwner = logicalOwnerOf(extraRef)
        if (extraOwner?.botId !== undefined) addBotCandidates(rt.botOf(extraOwner.botId))
        else if (extraOwner?.roomId !== undefined) addRoomCandidates(rt.roomOf(extraOwner.roomId))
        else addCandidate(extraRef, false)
      }
    }
    if (isImRequest && !targetOnly) {
      for (const bot of Object.values(state.bots ?? {})) addBotCandidates(bot, false)
      for (const room of Object.values(state.rooms ?? {})) addRoomCandidates(room, false)
    }

    // Consult the durable cross-segment send index before allowing a `fresh` send to skip
    // cold scans: a replayed raw `fresh: true` request after segment rotation and host
    // restart MUST still scan every recorded session (even beyond the recent-6 window).
    const indexHealthy = await ensureDurableSendIndexLoaded()
    let recordedBefore = false
    const recordedKeys = new Set()
    if (ownerKey !== undefined) recordedKeys.add(ownerKey)
    if (Array.isArray(refs)) {
      for (const extraRef of refs) {
        const extraKey = ownerKeyOf(logicalOwnerOf(extraRef))
        if (extraKey !== undefined) recordedKeys.add(extraKey)
      }
    }
    for (const key of recordedKeys) {
      const recordedSids = durableSendIndex.get(key)?.get(requestId)
      if (!recordedSids || recordedSids.size === 0) continue
      recordedBefore = true
      const currentSid = key.startsWith('room:')
        ? rt.sessionOfRoom?.(rt.roomOf(key.slice(5)))
        : rt.chatOf(key.slice(4))
      for (const sid of recordedSids) {
        addCandidate(sid, sid !== currentSid, true)
      }
    }

    // Check canonical persisted room ledger evidence first (works both on the live host
    // after an earlier DSH flush failure and after a host restart from disk snapshots).
    let pendingLedgerHit
    for (const roomId of candidateRoomIds) {
      const ledgerHit = roomLedgerAdmission(roomId)
      if (ledgerHit === undefined) continue
      if (ledgerHit.durable === true) return ledgerHit
      pendingLedgerHit ??= ledgerHit
    }

    const agents = ctx.get?.('agents')
    const coldCandidates = []
    const checkCandidateLive = (sid, meta) => {
      if (admittedRpcIds.get(sid)?.has(requestId)) {
        // The session-level cache says the evidence was seen here — but for a
        // live session that same evidence re-derives cheaply and exactly,
        // while the cache entry itself cannot tell a still-pending message
        // from one claimed and cancelled (or discarded) since. Only a
        // re-verified hit may shortcut the scan; anything else falls through
        // to the live derivation below, which is the same evidence without
        // the stale positive.
        if (liveAdmissionEvidence(sid, requestId) === true) {
          noteLogicalAdmittedRpc(sid, requestId)
          return { admitted: true, sessionId: sid, durable: false }
        }
      }
      const agent = agents?.get?.(sid)
      if (agent !== undefined) {
        const hit = liveAgentAdmission(agent, requestId)
        if (hit.admitted) {
          if (!hit.abortedStoppedOnly) noteAdmittedRpc(sid, requestId)
          return { admitted: true, sessionId: sid, durable: false }
        }
        // A message already CLAIMED by the in-flight turn — spliced out of
        // the pending inbox but not yet written as its `user/message` — is
        // admitted evidence too: the card can be gone precisely because this
        // answer is mid-consumption. Treating it as absent re-sends it, so it
        // counts as admitted-but-undurable here exactly like the cold-archive
        // fallback below already does, forcing the caller into the retryable
        // unconfirmed path until the write lands. It must NOT be cached into
        // the admitted-evidence maps, though: the claim is a transient
        // in-turn fact. If the turn is cancelled before the `user/message`
        // write lands, the evidence is genuinely gone — but a cached entry
        // would keep reporting the message as admitted forever, wedging every
        // redelivery behind a receipt that can never confirm.
        if (isClaimedInTurn(agent, requestId)) {
          return { admitted: true, sessionId: sid, durable: false }
        }
        return null
      }
      const session = ctx.sessions?.get?.(sid)
      if (session !== undefined) {
        const classified = classifyAdmittedEvidence(session.snapshotEvents?.(), {
          includeCompletedRoomClaims: canTrustCompletedRoomClaims(sid),
          isRoomClaimCancelled: roomClaimCancelChecker(sid),
        })
        if (classified.admitted.has(requestId)) {
          if (!classified.abortedStoppedClaims.has(requestId)) noteAdmittedRpc(sid, requestId)
          return { admitted: true, sessionId: sid, durable: false }
        }
        return null
      }
      coldCandidates.push([sid, meta])
      return null
    }
    for (const [sid, meta] of candidates) {
      const liveHit = checkCandidateLive(sid, meta)
      if (liveHit !== null) return liveHit
    }
    const resolveReissuedHit = async () => {
      const alias = await resolveReissuedRpcId(ownerKey, sessionId, requestId)
      if (alias === undefined || alias === requestId) return undefined
      const hit = await findAdmittedForSend({ ref, refs, sessionId, requestId: alias, callerSupplied, targetOnly, includeMemberSegments })
      if (hit?.admitted === true) return { ...hit, requestId: hit.requestId ?? alias }
      return undefined
    }
    const isApiRequest = typeof requestId === 'string' && requestId.startsWith('api:')
    // Only skip cold archive scans for brand-new, non-IM/non-API sends that have never been
    // recorded in the durable cross-segment send index — and ONLY while that index is both
    // healthy AND complete (no tail truncation, no LRU/cap eviction, no compaction drop).
    // Any replayed `fresh: true` request after rotation/restart or eviction runs the full
    // cold scan and consults the retained journal on disk when incomplete.
    const skipColdScan = !callerSupplied || (
      freshAttempt === true
      && !isImRequest
      && !isApiRequest
      && indexHealthy
      && durableSendIndexComplete
      && ownerKey !== undefined
      && !recordedBefore
    )
    if (!skipColdScan
      && !durableSendIndexCoversDisk
      && !isImRequest
      && !isApiRequest
      && recordedKeys.size > 0
      && sendAdmissionsPath !== undefined) {
      const retainedByOwner = await lookupRetainedSendSessionsAsync(recordedKeys, requestId)
      for (const [key, retainedSids] of retainedByOwner) {
        const currentSid = key.startsWith('room:')
          ? rt.sessionOfRoom?.(rt.roomOf(key.slice(5)))
          : rt.chatOf(key.slice(4))
        for (const sid of retainedSids) {
          if (candidates.has(sid)) continue
          const meta = { immutable: sid !== currentSid, scoped: true }
          candidates.set(sid, meta)
          const liveHit = checkCandidateLive(sid, meta)
          if (liveHit !== null) return liveHit
        }
      }
    }
    if (skipColdScan || coldCandidates.length === 0) {
      return pendingLedgerHit ?? (await resolveReissuedHit()) ?? { admitted: false }
    }
    let readFailure
    // Persisted evidence on a retired past part proves durability only when it is
    // an append-only `user/message`: a turn that started there is part of the
    // conversation's permanent transcript. A pending inbox entry stranded on a
    // superseded part is never consumed again — it counts as durable only once
    // the replacement part durably holds it, so it must not ack `durable: true`.
    const durableOnColdPart = (sid, hasUserMessageEvidence) => {
      if (hasUserMessageEvidence) return true
      return !isSupersededPart(sid)
    }
    // A scoped read failure fails closed — but ONLY a transient one. A
    // corrupt archive is a fundamentally different failure: corruption does
    // not heal by re-reading, so the evidence on that archive is already gone
    // for good, and neither failure mode may ever punish the messages that
    // have nothing to do with it. Treating the error as permanent stepped the
    // polling cursor past messages whose own delivery target was perfectly
    // healthy — every new message behind one damaged historical segment was
    // silently lost — while treating it as retryable head-of-line blocked
    // those same new messages behind an archive that can never answer. The
    // only consistent verdict is what the corruption actually means: the
    // archive's dedupe evidence no longer exists. The scan continues past it
    // exactly like evidence beyond the bounded history window it never
    // scanned either, dedupe falls back to the durable seenInbound store and
    // the admission-time requestId idempotency, the quarantine records the
    // damage with its repair guidance — and one corrupt historical segment
    // can neither drop nor block a single new message of a healthy target.
    // Genuine corruption of the DELIVERY target itself is unaffected: that
    // failure comes out of the send path (channel.js / delivery.js), where
    // the corrupt-session contract correctly stays permanent.
    const corruptReadsWarned = new Set()
    const skipCorruptArchive = (sid, error) => {
      if (!corruptReadsWarned.has(sid)) {
        corruptReadsWarned.add(sid)
        rt.warn?.('ds-bot: session archive %s is corrupt; its dedupe evidence is treated as lost and the scan continues past it: %s',
          sid, String(error?.message ?? error).slice(0, 160))
      }
      // Quarantine the damage read-only (with its repair guidance) without
      // ever letting the bookkeeping fail the scan itself.
      if (typeof rt.noteCorruptSession === 'function') {
        void Promise.resolve(rt.noteCorruptSession(sid, error)).catch(() => {})
      }
    }
    for (const [sid, meta] of coldCandidates) {
      const cached = inspectedSettledSessionRpcIds.get(sid)
      if (cached !== undefined) {
        touchMapEntry(inspectedSettledSessionRpcIds, sid, cached)
        const cachedEntry = cached.get(requestId)
        if (cachedEntry !== undefined) {
          const userMessage = cachedEntry.userMessage === true
          const durable = durableOnColdPart(sid, userMessage)
          noteAdmittedRpc(sid, requestId, { durable, userMessage })
          return { admitted: true, sessionId: sid, durable, userMessage }
        }
        continue
      }
      const read = await rt.readSessionEvidence?.(sid, AbortSignal.timeout(HISTORY_TIMEOUT_MS), { preferPersisted: true })
      if (!read || read.status === 'unavailable') return pendingLedgerHit ?? { admitted: false }
      if (read.status === 'error') {
        if (typeof rt.isCorruptSessionError === 'function' && rt.isCorruptSessionError(read.error)) {
          skipCorruptArchive(sid, read.error)
          continue
        }
        if (meta.scoped !== false && readFailure === undefined) readFailure = read.error
        continue
      }
      const classified = classifyAdmittedEvidence(read.events, {
        includeCompletedRoomClaims: canTrustCompletedRoomClaims(sid),
        isRoomClaimCancelled: roomClaimCancelChecker(sid),
      })
      const foundIds = classified.admitted
      const isPersisted = read.persisted === true
      if (meta.immutable && read.status === 'ok' && isPersisted) {
        const entries = new Map()
        for (const id of foundIds) {
          if (classified.abortedStoppedClaims.has(id)) continue
          entries.set(id, { userMessage: classified.userMessages.has(id) })
        }
        inspectedSettledSessionRpcIds.set(sid, entries)
        while (inspectedSettledSessionRpcIds.size > MAX_INSPECTED_SESSIONS) {
          inspectedSettledSessionRpcIds.delete(inspectedSettledSessionRpcIds.keys().next().value)
        }
      }
      if (foundIds.has(requestId)) {
        const userMessage = classified.userMessages.has(requestId)
        const durable = isPersisted && durableOnColdPart(sid, userMessage)
        if (!classified.abortedStoppedClaims.has(requestId)) {
          noteAdmittedRpc(sid, requestId, { durable, userMessage })
        }
        return { admitted: true, sessionId: sid, durable, userMessage }
      }
      if (!isPersisted || read.status === 'not_found') {
        const attachedAgent = agents?.get?.(sid)
        const attachedHit = liveAgentAdmission(attachedAgent, requestId)
        if (attachedHit.admitted) {
          if (!attachedHit.abortedStoppedOnly) noteAdmittedRpc(sid, requestId)
          return { admitted: true, sessionId: sid, durable: false }
        }
        // Same uncacheable-transient rule as the live-agent branch above: a
        // claim that never becomes a `user/message` is no admission at all,
        // so it must be re-derived on every scan instead of poisoning the cache.
        if (attachedAgent !== undefined && isClaimedInTurn(attachedAgent, requestId)) {
          return { admitted: true, sessionId: sid, durable: false }
        }
        const attachedSession = ctx.sessions?.get?.(sid)
        if (attachedSession !== undefined) {
          const attachedClassified = classifyAdmittedEvidence(attachedSession.snapshotEvents?.(), {
            includeCompletedRoomClaims: canTrustCompletedRoomClaims(sid),
            isRoomClaimCancelled: roomClaimCancelChecker(sid),
          })
          if (attachedClassified.admitted.has(requestId)) {
            if (!attachedClassified.abortedStoppedClaims.has(requestId)) noteAdmittedRpc(sid, requestId)
            return { admitted: true, sessionId: sid, durable: false }
          }
        }
      }
    }
    if (readFailure !== undefined) {
      // Only a transient read failure ever reaches this point — corruption is
      // skipped as lost evidence above — so it is thrown undecorated and
      // retryable: the redelivery re-scans once the I/O error heals, and no
      // message is ever stepped past or blocked by damage it cannot see.
      throw readFailure
    }
    return pendingLedgerHit ?? (await resolveReissuedHit()) ?? { admitted: false }
  }

  const isDurableProofStillValid = (sid, requestId, userMessage = false) => {
    if (userMessage === true) return true
    if (typeof sid !== 'string' || sid === '') return false
    const owner = logicalOwnerOf(sid)
    if (owner?.roomId !== undefined && typeof requestId === 'string' && requestId.trim() !== '') {
      if (rt.findRoomLedgerRpc?.(owner.roomId, requestId)?.persisted === true) return true
    }
    if (requestId === undefined) return !isSupersededPart(sid)
    const agent = ctx.get?.('agents')?.get?.(sid)
    const session = agent?.session ?? ctx.sessions?.get?.(sid)
    if (isSupersededPart(sid)) {
      const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : undefined
      if (!Array.isArray(events)) return false
      return events.some(
        ev => ev?.type === 'user/message' && (
          ev.data?.id === requestId
          || ev.data?.message?.id === requestId
          || ev.data?.source?.rpcId === requestId
        ),
      )
    }
    const hasLiveInspect = typeof session?.snapshotEvents === 'function' || agent?.inbox !== undefined
    if (!hasLiveInspect) return true
    const kind = liveAdmissionKind(sid, requestId)
    return kind === 'userMessage' || kind === 'inbox'
  }

  const isAdmittedForSend = async (args) => (await findAdmittedForSend(args)).admitted === true

  // Read-only lookup for legacy archived `bot.tasks[]` (e.g. `read_own_chat` archive recall).
  const taskById = (taskId) => {
    if (typeof taskId !== 'string' || taskId === '') return undefined
    for (const bot of Object.values(state.bots ?? {})) {
      const task = (bot.tasks ?? []).find(item => item?.id === taskId)
      if (task !== undefined) return { bot, task }
    }
    return undefined
  }

  const taskBySession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    for (const bot of Object.values(state.bots ?? {})) {
      const task = (bot.tasks ?? []).find(
        item => item?.sessionId === sessionId || (item?.segments ?? []).some(seg => seg?.sessionId === sessionId),
      )
      if (task !== undefined) return { bot, task }
    }
    return undefined
  }

  const forgetTaskSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    admittedRpcIds.delete(sessionId)
    sessionRpcDurability.delete(sessionId)
    reissuedRpcIds.delete(sessionId)
    rt.taskOwners?.delete(sessionId)
  }

  const forgetBotTasks = (bot) => {
    // Do NOT delete `bot.tasks` here: `roster.js:deleteBot` reads `openSessions(bot)`
    // immediately after to archive memory, preserve `privateArchives[].sessionIds`,
    // release sessions, and await `deleteSegmentNotes`.
    forgetTaskSession(bot?.id)
    if (typeof bot?.id === 'string' && bot.id !== '') {
      admittedLogicalRpcIds.delete(`bot:${bot.id}`)
      reissuedRpcIds.delete(`bot:${bot.id}`)
    }
    forgetTaskSession(rt.chatOf?.(bot?.id))
    for (const task of tasksOf(bot)) {
      rt.cancelApprovals?.(task.sessionId)
      dropReportFile(task.reportFile)
      for (const sid of taskSessionIds(task)) forgetTaskSession(sid)
    }
  }

  // Keep send-admission RPC tracking and group-relay discard hooks alive after retiring L3/L4.
  ctx.on?.('agent/inbox/inserted', ({ agent, message } = {}) => {
    if (message?.source?.rpcId !== undefined) {
      noteAdmittedRpc(agent?.id ?? agent?.session?.id, message.source.rpcId)
    }
  })

  ctx.on?.('agent/inbox/discarded', ({ agent, message } = {}) => {
    // A discarded inbox entry was cancelled before it ever became a turn:
    // every cached admission hint built on its presence — from the live
    // `agent/inbox/inserted` note to an inbox-only durability proof — is void
    // unless the message did reach the transcript as its user/message. The
    // cache only ever drops VOLATILE entries; an append-only user/message
    // receipt stays valid evidence forever, and entries whose live events
    // already hold that receipt are left in place. Messages removed merely
    // to be moved (wake reordering, part-switch handoff) are excluded: they
    // are re-inserted atomically inside the move, so nothing was lost.
    const discardSid = agent?.id ?? agent?.session?.id
    if (message?.id !== undefined && !rt.isMovingInboxMessage?.(message.id)) {
      const ids = [message.id, message.source?.rpcId].filter(id => id !== undefined)
      const events = agent?.session?.snapshotEvents?.()
      const hasUserMessageReceipt = id => Array.isArray(events) && events.some(
        ev => ev?.type === 'user/message' && (
          ev.data?.id === id
          || ev.data?.message?.id === id
          || ev.data?.source?.rpcId === id
        ),
      )
      for (const id of ids) {
        if (hasUserMessageReceipt(id)) continue
        dropAdmittedRpc(discardSid, id)
      }
    }
    const src = message?.source
    if (src?.kind === SOURCE_KIND && !rt.isMovingInboxMessage?.(message?.id) && !rt.isEffortReplayDiscard?.(message?.id)) {
      if (typeof src.exchangeId === 'string' && src.exchangeId !== '') {
        rt.forgetDelivery?.(src.exchangeId)
      }
      if (src.role === 'post') {
        rt.roomRelayDiscarded?.(src, discardSid)
        return
      }
      if (src.role === 'room' && typeof src.exchangeId === 'string' && src.exchangeId !== '') {
        // Never claimed by a turn. A waiter for this session is the live round's
        // handle: resolving it lets that round close the call. With no waiter, the
        // queued room_call is still `running` in coordDb and blocks room-report
        // until it is settled here. A waiter owned by another session is left alone.
        const waiter = discardSid !== undefined ? rt.roomWaiters?.get?.(src.exchangeId) : undefined
        if (waiter?.sessionId === discardSid) {
          rt.roomWaiters.delete(src.exchangeId)
          waiter.resolve(null)
        } else if (waiter === undefined) {
          rt.finishLateRoomExchange?.(src.exchangeId)
          if (discardSid !== undefined) rt.settleUnadmittedRoomCall?.(discardSid, src)
        }
      }
      const groupOwner = discardSid !== undefined ? rt.groupOwners?.get(discardSid) : undefined
      if (groupOwner !== undefined) {
        void rt.settleRoomReports?.(groupOwner.roomId).catch(error => rt.warn('ds-bot: settling reports after discarded delivery failed: %s', error))
      }
    }
  })

  ctx.on?.('session/event', (session, event) => {
    if (event?.type === 'user/message' && event.data?.source?.rpcId !== undefined) {
      noteAdmittedRpc(session?.id, event.data.source.rpcId)
    }
  })

  const reportsDir = typeof rt.home === 'string' && rt.home !== '' ? join(rt.home, 'reports') : undefined
  const tasksOf = bot => Array.isArray(bot?.tasks) ? bot.tasks : []
  const retiredTasks = () => Array.isArray(state.retiredTasks) ? state.retiredTasks : []
  const retiredTaskSessionIds = bot => Array.isArray(bot?.retiredTaskSessions) ? bot.retiredTaskSessions : []
  const taskSessionIds = (task) => {
    const ids = []
    if (typeof task?.sessionId === 'string' && task.sessionId !== '') ids.push(task.sessionId)
    for (const seg of task?.segments ?? []) {
      if (typeof seg?.sessionId === 'string' && seg.sessionId !== '') ids.push(seg.sessionId)
    }
    return [...new Set(ids)]
  }
  const ownedTaskSessionIds = (task) => {
    const inherited = new Set((task?.inheritedSegments ?? []).map(segment => segment?.sessionId))
    return taskSessionIds(task).filter(id => id !== task?.from && !inherited.has(id))
  }
  const dropReportFile = (file) => {
    if (typeof file !== 'string' || !/^[A-Za-z0-9_-]+\.txt$/.test(file)) return true
    if (reportsDir === undefined || rt.readOnly?.() !== undefined) return false
    try {
      rmSync(join(reportsDir, file), { force: true })
      return true
    } catch {
      return false
    }
  }
  const archivedTaskSessions = new Set()
  const hasRegistryArchiveList = () => {
    try {
      const archived = ctx.workspaceRegistry?.archivedSessionIds
      return archived !== undefined && archived !== null
    } catch {
      return false
    }
  }
  const rememberArchivedTaskSession = (id) => {
    if (typeof id !== 'string' || id === '' || hasRegistryArchiveList()) return
    archivedTaskSessions.delete(id)
    archivedTaskSessions.add(id)
    if (archivedTaskSessions.size > MAX_ARCHIVED_TASK_FALLBACK) {
      const oldest = archivedTaskSessions.values().next().value
      if (oldest !== undefined) archivedTaskSessions.delete(oldest)
    }
  }
  const sessionAlreadyArchived = (id) => {
    try {
      const archived = ctx.workspaceRegistry?.archivedSessionIds
      if (archived !== undefined && archived !== null) {
        if (archived instanceof Set) return archived.has(id)
        if (Array.isArray(archived)) return archived.includes(id)
        if (typeof archived[Symbol.iterator] === 'function') {
          for (const item of archived) if (item === id) return true
          return false
        }
      }
    } catch {}
    return archivedTaskSessions.has(id)
  }
  const hasSessionOwner = id => hasLiveSessionOwner(id) || rt.pastOwners.has(id)
  const isInherited = id => Object.values(state.bots ?? {}).some(bot => tasksOf(bot).some(task =>
    task?.from === id || task?.inheritedSegments?.some(segment => segment?.sessionId === id)))
  // All legacy per-Bot background task sessions (task_start, fg-handoff, bot-handoff)
  // no longer have any UI entry after #2808, so every settled legacy task session
  // migrates its schedules back to the Bot/room chat and archives cleanly.
  const unarchivedSettledHandoffIds = (task) => {
    if (!task || !isTerminalTaskStatus(task.status)) return []
    return ownedTaskSessionIds(task).filter(id => !hasLiveSessionOwner(id) && !isInherited(id) && !sessionAlreadyArchived(id))
  }
  const retirementTarget = ({ botId, roomId }) => {
    if (rt.botOf(botId) === undefined) return undefined
    if (roomId === undefined) return rt.chatOf(botId)
    const room = rt.roomOf(roomId)
    return room?.members?.includes(botId) ? room.sessions?.[botId] : undefined
  }
  const cleanPrunedSession = (id) => {
    for (const entries of [state.closedCards, state.closedCardSeqs, state.exchangeTurns, state.questions, state.views, state.resolvedViews, state.switching]) {
      if (entries !== undefined) delete entries[id]
    }
    admittedRpcIds.delete(id)
    rt.renewMemory?.(id)
    rt.forgetSessionParts?.(id)
    rt.forgetSessionTurn?.(id)
    rt.forgetSessionModel?.(id)
    rt.releaseSession?.(id, { reason: 'task-pruned' })
    return rt.deleteSegmentNotes?.([id])
  }
  const sessionBusy = (id) => {
    const agent = ctx.get?.('agents')?.get?.(id)
    return agent?.status === 'running' || rt.live?.get?.(id)?.turn !== undefined
      || rt.hasPendingRecovery?.(id) === true || rt.isSwitchingPart?.(id) === true
      || state.switching?.[id] !== undefined || (rt.runningJobs?.(id)?.length ?? 0) > 0
  }

  function pruneSettledTasks(bot, keepSessions = new Set()) {
    const settled = tasksOf(bot).filter(task => task && isTerminalTaskStatus(task.status))
    const excess = settled.length - MAX_SETTLED_TASKS
    if (excess <= 0) return []
    const dropped = new Set()
    for (const task of settled.slice(0, excess)) {
      const ids = taskSessionIds(task)
      if (ids.some(id => keepSessions.has(id) || sessionBusy(id))) continue
      state.retiredTasks = [...retiredTasks(), { botId: bot.id, roomId: task.roomId, sessionIds: ownedTaskSessionIds(task), reportFile: task.reportFile }]
      bot.retiredTaskSessions = [...new Set([...retiredTaskSessionIds(bot), ...ids])]
      dropped.add(task)
    }
    if (dropped.size > 0) bot.tasks = tasksOf(bot).filter(task => !dropped.has(task))
    return [...dropped]
  }

  let retirement = Promise.resolve()
  let retirementStopped = false
  let retirementRetryTimer
  let retirementRetryDelay = 1000
  const writeAccess = () => retirementStopped || rt.readOnly?.() !== undefined ? undefined : rt.teamWriteAccess?.()
  const ownsRetirement = () => writeAccess() === 'locked'
  const resetRetirementRetry = () => {
    clearTimeout(retirementRetryTimer)
    retirementRetryTimer = undefined
    retirementRetryDelay = 1000
  }
  const retryRetirement = () => {
    if (retirementRetryTimer !== undefined || !ownsRetirement()) return
    retirementRetryTimer = setTimeout(() => {
      retirementRetryTimer = undefined
      if (ownsRetirement()) void retireTasks()
    }, retirementRetryDelay)
    retirementRetryTimer.unref?.()
    retirementRetryDelay = Math.min(retirementRetryDelay * 2, 15_000)
  }
  const stopRetiringTasks = () => {
    retirementStopped = true
    resetRetirementRetry()
    return retirement
  }
  async function updateRetirement(entry, next) {
    const before = retiredTasks()
    const after = before.flatMap(item => item === entry ? (next === undefined ? [] : [next]) : [item])
    state.retiredTasks = after
    try {
      await rt.save({ required: true })
    } catch (error) {
      if (state.retiredTasks === after) state.retiredTasks = before
      throw error
    }
  }

  // Safely archives legacy pruned/settled task sessions on upgrade, moving any schedules
  // attached to retired task sessions back to the Bot's foreground chat before archiving.
  function retireTasks(bots = [], keepSessions = new Set()) {
    retirement = retirement.then(async () => {
      const access = writeAccess()
      if (access === undefined) return
      const pruned = bots.filter(bot => rt.botOf(bot.id) === bot)
        .flatMap(bot => pruneSettledTasks(bot, keepSessions))
      const pending = retiredTasks().slice()
      const unarchivedHandoffs = access === 'locked'
        ? Object.values(state.bots ?? {}).flatMap(bot => tasksOf(bot).flatMap((task) => {
            const ids = unarchivedSettledHandoffIds(task)
            return ids.length > 0 ? [{ bot, task, sessionIds: ids }] : []
          }))
        : []
      if (pruned.length === 0 && (access !== 'locked' || (pending.length === 0 && unarchivedHandoffs.length === 0))) return
      await rt.save({ required: true })
      if (access !== 'locked') return
      let retry = false
      for (const entry of pending) {
        const current = () => ownsRetirement() && retiredTasks().includes(entry)
        if (!current()) return
        const remaining = []
        for (const id of entry.sessionIds ?? []) {
          if (!current()) return
          if (hasSessionOwner(id)) continue
          if (keepSessions.has(id) || sessionBusy(id) || isInherited(id)) {
            remaining.push(id)
            continue
          }
          try {
            const target = retirementTarget(entry)
            if (target !== undefined) await rt.moveSchedules?.(id, target)
            if (!current()) return
            if (hasSessionOwner(id)) continue
            if (sessionBusy(id) || isInherited(id) || retirementTarget(entry) !== target) {
              remaining.push(id)
              continue
            }
            if (!sessionAlreadyArchived(id)) {
              await ctx.workspaceRegistry?.archiveSession?.(id)
              rememberArchivedTaskSession(id)
            }
          } catch (error) {
            if (error?.name !== 'WorkspaceUnknownSessionError' || error.sessionId !== id) {
              remaining.push(id)
              if (error?.code !== 'schedule/pending') {
                rt.warn?.('ds-bot: task Session %s not archived yet: %s', id, error)
                retry = true
              }
              continue
            }
            rememberArchivedTaskSession(id)
          }
          if (!current()) return
          if (!hasSessionOwner(id)) await cleanPrunedSession(id)
        }
        if (!current()) return
        if (remaining.length > 0 && remaining.length === (entry.sessionIds ?? []).length) continue
        let completed = entry
        if ((entry.sessionIds ?? []).length > 0) {
          completed = { ...entry, sessionIds: remaining }
          await updateRetirement(entry, completed)
        }
        if (remaining.length > 0 || !ownsRetirement() || !retiredTasks().includes(completed)) continue
        if (dropReportFile(completed.reportFile)) await updateRetirement(completed, undefined)
      }
      for (const { bot, task, sessionIds } of unarchivedHandoffs) {
        if (!ownsRetirement()) return
        if (rt.botOf(bot.id) !== bot || !tasksOf(bot).includes(task)) continue
        for (const id of sessionIds) {
          if (!ownsRetirement()) return
          if (hasLiveSessionOwner(id) || sessionAlreadyArchived(id)) continue
          if (keepSessions.has(id) || sessionBusy(id)) continue
          try {
            const target = retirementTarget({ botId: bot.id, roomId: task.roomId })
            if (target !== undefined && target !== id) await rt.moveSchedules?.(id, target)
            if (!ownsRetirement()) return
            if (hasLiveSessionOwner(id) || sessionAlreadyArchived(id)) continue
            if (keepSessions.has(id) || sessionBusy(id) || retirementTarget({ botId: bot.id, roomId: task.roomId }) !== target) continue
            await ctx.workspaceRegistry?.archiveSession?.(id)
            rememberArchivedTaskSession(id)
            rt.releaseSession?.(id, { reason: 'task-archived' })
          } catch (error) {
            if (error?.name === 'WorkspaceUnknownSessionError' && error.sessionId === id) {
              rememberArchivedTaskSession(id)
              rt.releaseSession?.(id, { reason: 'task-archived' })
              continue
            }
            if (error?.code !== 'schedule/pending') {
              rt.warn?.('ds-bot: task Session %s not archived yet: %s', id, error)
              retry = true
            }
          }
        }
      }
      if (retry) retryRetirement()
      else resetRetirementRetry()
    }).catch((error) => {
      if (ownsRetirement()) rt.warn?.('ds-bot: task retirement failed: %s', error)
    })
    return retirement
  }

  // The startup recovery scheduler must know which rows this upgrade migration will
  // retire or rebind before it may dispatch independently ready work ahead of slow D2
  // probes. Keep the marker derivation shared so the early pass can never race a row
  // the later migration is about to stop.
  function startupLegacyTaskMarkers() {
    const legacyTaskIds = new Set()
    const legacyTaskSessionIds = new Set()
    const ownedSessions = new Map()
    // Build the set of real non-task live sessions (Bot foreground chats + Room/group sessions)
    // WITHOUT consulting `rt.chatOwners` / `rt.taskOwners`, because `store.js:indexSessions()`
    // pre-indexes active legacy `bot.tasks[]` into `chatOwners`/`taskOwners` at startup.
    const liveNonTaskSessions = new Set()
    for (const bot of Object.values(state.bots ?? {})) {
      // Only the Bot's current foreground session (`rt.chatOf(bot.id)`) is live.
      // Never add `bot.id` unconditionally: a Bot's initial session ID equals `bot.id`,
      // and after a legacy `fg-handoff` or rollover `bot.id` may belong to a retired task.
      const chatId = rt.chatOf?.(bot?.id)
      if (typeof chatId === 'string' && chatId !== '') liveNonTaskSessions.add(chatId)
    }
    for (const room of Object.values(state.rooms ?? {})) {
      const roomSid = rt.sessionOfRoom?.(room)
      if (typeof roomSid === 'string' && roomSid !== '') liveNonTaskSessions.add(roomSid)
      for (const sid of Object.values(room?.sessions ?? {})) {
        if (typeof sid === 'string' && sid !== '') liveNonTaskSessions.add(sid)
      }
    }
    for (const bot of Object.values(state.bots ?? {})) {
      if (!Array.isArray(bot.tasks) || bot.tasks.length === 0) continue
      for (const task of bot.tasks) {
        if (typeof task?.id === 'string' && task.id !== '') legacyTaskIds.add(task.id)
        const owned = ownedTaskSessionIds(task).filter(sid => !liveNonTaskSessions.has(sid) && !isInherited(sid))
        ownedSessions.set(task, owned)
        for (const sid of owned) legacyTaskSessionIds.add(sid)
      }
    }
    return { legacyTaskIds, legacyTaskSessionIds, ownedSessions }
  }

  function startupLegacyWorkMatch(work, markers = startupLegacyTaskMarkers()) {
    const isLegacyTaskWork = work.workId.startsWith('task:')
    const targetChat = rt.chatOf?.(work.botId)
    const linkedTaskId = typeof work.apiMeta?.taskId === 'string'
      ? work.apiMeta.taskId
      : (typeof work.meta?.taskId === 'string' ? work.meta.taskId : undefined)
    const boundToRetiredTaskSession = (linkedTaskId !== undefined && markers.legacyTaskIds.has(linkedTaskId) && work.sessionId !== targetChat)
      || (typeof work.sessionId === 'string' && markers.legacyTaskSessionIds.has(work.sessionId))
    return { task: isLegacyTaskWork, handoff: !isLegacyTaskWork && boundToRetiredTaskSession, targetChat }
  }

  // Safe upgrade migration: cleanly archive/close any legacy active `bot.tasks[]` in
  // `state.json` and any legacy non-terminal `task:*` works in `coordination.sqlite`
  // left behind by v0.3.9–v0.4.3, without losing archived session history or failing boot.
  async function reconcileTasksAfterRestart(keepSessions = new Set()) {
    if (rt.readOnly?.() !== undefined || rt.coordDbError?.() != null) {
      return { retiredStateTasks: 0, retiredCoordWorks: 0 }
    }
    const now = Date.now()
    let retiredStateTasks = 0
    const markers = startupLegacyTaskMarkers()
    const botsWithTasks = []
    for (const bot of Object.values(state.bots ?? {})) {
      if (!Array.isArray(bot.tasks) || bot.tasks.length === 0) continue
      botsWithTasks.push(bot)
      for (const task of bot.tasks) {
        const owned = markers.ownedSessions.get(task) ?? []
        if (!task || isTerminalTaskStatus(task.status)) continue
        task.status = 'stopped'
        task.retired = true
        task.finishedAt ??= now
        task.updatedAt = now
        task.summary ??= 'Archived on upgrade: per-Bot background task sessions were retired.'
        retiredStateTasks += 1
        const roomMeta = typeof task.roomId === 'string' && task.roomId !== '' ? { roomId: task.roomId } : {}
        for (const sid of owned) {
          rt.chatOwners?.delete(sid)
          rt.taskOwners?.delete(sid)
          rt.pastOwners?.set(sid, { botId: bot.id, ...roomMeta })
        }
      }
    }
    if (Array.isArray(state.pendingHandoffInputs) && state.pendingHandoffInputs.length > 0) {
      delete state.pendingHandoffInputs
      retiredStateTasks += 1
    }

    let retiredCoordWorks = 0
    let shouldKickScheduler = false
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (coordDb && !coordDb.readonly && !coordDb.isClosed?.()) {
      try {
        // Scan ALL active works (`limit: null`) so large settled histories never truncate migration.
        // Retire ONLY legacy per-Bot background task works (`task:*`) and legacy `bot-handoff`
        // delegations bound to retired task IDs/sessions (`apiMeta.taskId`, `meta.taskId`, or
        // owned retired task sessionId). Never match `logicalAddress` alone because live multi-Bot
        // delegations also use `task:<exchangeId>` logical addresses.
        const activeWorks = coordDb.listWorks({ activeOnly: true, limit: null })
        for (const w of activeWorks) {
          if (!w || ['done', 'failed', 'stopped'].includes(w.status)) continue
          const legacyMatch = startupLegacyWorkMatch(w, markers)
          const isLegacyTaskWork = legacyMatch.task
          const isLegacyHandoffWork = legacyMatch.handoff
          const targetChat = legacyMatch.targetChat
          if (!isLegacyTaskWork && !isLegacyHandoffWork) continue

          if (isLegacyTaskWork) {
            const res = coordDb.stopWork(w.workId, {
              reason: 'Per-Bot background task sessions were retired on upgrade',
              cascadeChildren: true,
              notifyParents: false,
            })
            if (res?.settled) {
              retiredCoordWorks += 1
              for (const call of res.settledCalls ?? []) {
                if (!call?.parentWorkId) continue
                const repaired = coordDb.unstarveWaitingWork?.(call.parentWorkId, { reason: 'legacy_task_retired' })
                if (repaired?.action === 'requeued') shouldKickScheduler = true
              }
            }
            continue
          }

          // Legacy `bot-handoff` delegation: if it was still queued with zero deliveries to the
          // retired task session, rebind it directly to the Bot's foreground chat so it still runs,
          // and clear `apiMeta.taskId` so repeated startup reconciliations are idempotent.
          // Otherwise settle it cleanly with `notifyParents: true` so waiting caller Bots wake up.
          const unconsumedQueued = w.status === 'queued'
            && (w.lastDeliveredSeq ?? 0) === 0
            && (w.lastConsumedSeq ?? 0) === 0
            && !w.activeDeliveryKey
          if (unconsumedQueued && typeof targetChat === 'string' && targetChat !== '' && targetChat !== w.sessionId) {
            const rebound = coordDb.rebindSession?.(w.workId, targetChat, { enqueue: true, reason: 'legacy_bot_handoff_retired' })
            if (rebound !== undefined) {
              if (w.apiMeta?.taskId !== undefined) {
                coordDb.updateApiMeta?.(w.workId, { taskId: undefined, origin: 'rebound-from-bot-handoff' })
              }
              retiredCoordWorks += 1
              shouldKickScheduler = true
              continue
            }
          }
          const senderName = rt.botOf?.(w.botId)?.name ?? 'The other Bot'
          const tag = w.workRef ? ` #${w.workRef}` : ''
          const summaryText = 'Background handoff task session was retired on upgrade.'
          const res = coordDb.stopWork(w.workId, {
            reason: summaryText,
            cascadeChildren: true,
            notifyParents: true,
            summary: summaryText,
            resultMeta: {
              role: 'reply',
              replyTo: w.workId,
              ...(w.workRef ? { workRef: w.workRef } : {}),
              senderName,
              renderedText: `[Work${tag} stopped · ${senderName}]\n${summaryText}`,
              source: {
                replyTo: w.workId,
                ...(w.workRef ? { workRef: w.workRef } : {}),
                senderName,
              },
            },
          })
          if (res?.settled) {
            retiredCoordWorks += 1
            if ((res.wokenParents?.length ?? 0) > 0 || (res.wokenAskers?.length ?? 0) > 0) {
              shouldKickScheduler = true
            }
          }
        }
      } catch (error) {
        rt.warn?.('ds-bot: retiring legacy task works on startup failed: %s', error?.message ?? error)
      }
    }

    if (retiredStateTasks > 0) {
      try { await rt.save?.() } catch {}
    }
    if (botsWithTasks.length > 0 || retiredTasks().length > 0) {
      await retireTasks(botsWithTasks, keepSessions)
    }
    if (shouldKickScheduler) rt.kickScheduler?.()
    return { retiredStateTasks, retiredCoordWorks }
  }

  rt.onBeforeLockRelease?.(() => Promise.allSettled([stopRetiringTasks(), stopSendAdmissions()]))

  Object.assign(rt, {
    startTask: async () => { throw retiredError() },
    canMoveForeground: () => false,
    canBackgroundView: () => ({}),
    mustIsolateHiddenWork: () => false,
    shouldSpawnPeerTask: () => false,
    shouldMoveForeground: () => false,
    isLocalCliSession,
    isSupersededPart,
    isDurableProofStillValid,
    isAdmittedOn,
    isUserMessageDurable,
    findAdmittedForSend,
    isAdmittedForSend,
    inspectBurnedPrompt,
    noteReissuedPrompt,
    collectReissuedSourceIds,
    confirmSessionFlushed,
    waitForUserMessagePersisted,
    noteAdmittedRpc,
    noteSendPrompted,
    recordSendAttempt,
    noteRoomLedgerRpcDurable,
    isHandingOff: () => false,
    isTaskSettling: () => false,
    consumeEmptyTaskWake: () => false,
    guardTaskInputPreStep: undefined,
    handoffForeground: async () => { throw retiredError('Moving a live turn to a background task has been retired. Queue your message or delegate to another Bot.') },
    moveForegroundToBackground: async () => { throw retiredError('Moving a live turn to a background task has been retired. Queue your message or delegate to another Bot.') },
    spawnBotHandoffTask: async () => { throw retiredError() },
    stopTask: async () => false,
    stopAllTasksOfBot: async () => {},
    hasRoomTasks: () => false,
    activeRoomTasks: () => [],
    stopMemberRoomTasks: async () => {},
    stopRoomTasks: async () => {},
    deliverToTask: async () => { throw retiredError() },
    taskViewOf: () => [],
    taskById,
    taskBySession,
    taskStatusOf: () => undefined,
    forgetBotTasks,
    reconcileEndedTask: async () => false,
    reconcileTasksAfterRestart,
    isStartupLegacyTaskWork: (work) => {
      const match = startupLegacyWorkMatch(work)
      return match.task || match.handoff
    },
    startupLegacyTaskWorkMatcher: () => {
      const markers = startupLegacyTaskMarkers()
      return (work) => {
        const match = startupLegacyWorkMatch(work, markers)
        return match.task || match.handoff
      }
    },
    retireTasks,
    retireSettledTasksAfterIdle: () => {},
    onTaskEvent: () => () => {},
  })
}
