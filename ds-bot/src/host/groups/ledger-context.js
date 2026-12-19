import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseBook } from '../ledger.js'
import { alignGroupSessionLines, extractGroupSessionLines, isLedgerLifecycleEvent, KIND_RESIDUE, lineOverflow, lineText, lineWriteKeyOf, lostSession, memberLine, noticeText, REPORT_WORK_KIND, ROOM_LOG_MAX } from './helpers.js'
import { headOf, textOf } from '../text.js'
import { DISPATCH_FLUSH_TIMEOUT_MS, GROUP_LINE_READ, HISTORY_PAGE, HISTORY_TIMEOUT_MS, REFERENCE_KIND, SOURCE_KIND, TEXT_KEPT } from '../constants.js'
import { rm } from 'node:fs/promises'
import { isVisibleRoute } from '../room-message.js'
import { stripToolCallTags } from '../../shared/assistant-text.js'
import { captureMentionRefs, referenceSpans } from '../../shared/mentions.js'
import { boundedDispatchStage, positiveTimeoutMs } from '../dispatch-stage.js'
import { parseReplies, REPLY_ELISION, stripRelayPrefix } from '../../shared/group-replies.js'
import { viaOf } from '../../shared/im-platforms.js'
import { searchGroupBook } from '../group-search.js'
import { redactDeep } from '../secrets.js'

export function createGroupLedgerContext({ rt, gs, deps }) {
  const { ctx } = rt
  const {
    ROOM_LEDGER_RETRY_DELAYS_MS,
    activeRoomLedgerRecoveries,
    activityContexts,
    atHintAt,
    backfilled,
    backfilling,
    bookOf,
    cleanLiveRoomScans,
    existingDb,
    existingWritableDb,
    failedRoomLedgerHandovers,
    handoverIndexCache,
    inFlightPreStepRoomMessages,
    inFlightRecoveredDispatches,
    inFlightRoomDrains,
    laterPosts,
    lineWrites,
    oldLogName,
    pendingColdRoomReconstructions,
    pendingRoomLedgerRetries,
    pendingSessionHandovers,
    permanentlyUnverifiablePendingSeqs,
    persistedCheck,
    reconciled,
    reconciledReadOnlyLen,
    reconstructingRoomLedger,
    roomLineListeners,
    roomStopGen,
    rowsDerivedCache,
    saveSoon,
    sessionClaimedGen,
    sessionClaimedSeqs,
    sessionTurnWaiters,
    stoppedFinishing,
    supersededSeqsCache,
    unhandledTurnScanCache,
    unpersistedRoomSupersedes,
    writes,
  } = gs

  const rt_groupActivityContext = (room, sessionId, turn) => {
    const context = activityContexts.get(`${sessionId}:${turn}`)
    if (context === undefined || context.roomId !== room.id) return {}
    const line = rt.ledger.record(bookOf(room.id), context.seq)
      ?? room.log.find(item => item.seq === context.seq)
    const trigger = line !== undefined && line.kind === undefined
      ? projectRoomLine(room, line).text : undefined
    const work = context.workId ? existingDb()?.getWork(context.workId) : undefined
    return { trigger, goal: context.goal, workStatus: work?.status }
  }

  const importLegacyGroupBook = (book) => {
    const roomId = book.slice('group-'.length)
    const lines = new Map()
    const keep = (line, text = line.text) => lines.set(line.seq, typeof text === 'string'
      ? { ...line, text, length: line.length ?? text.length }
      : line)
    for (const line of rt.roomOf(roomId)?.log ?? []) {
      if (!Number.isInteger(line?.seq)) continue
      let text = line.text
      if (line.length !== undefined) {
        try { text = readFileSync(join(rt.home, 'group-lines', roomId, `${line.seq}.txt`), 'utf8') } catch { /* only its start was kept */ }
      }
      keep(line, text)
    }
    try {
      for (const line of parseBook(readFileSync(join(rt.home, 'group-logs', `${oldLogName(roomId)}.jsonl`), 'utf8'))) {
        if (Number.isInteger(line.seq)) keep(line)
      }
    } catch { /* no log of its own yet */ }
    return [...lines.values()].sort((a, b) => a.seq - b.seq)
  }

  const ensureRoomLog = (room) => {
    room.log ??= []
    if (typeof room.seq !== 'number') {
      room.log = room.log.map((line, index) => ({ ...line, seq: index + 1 }))
      room.seq = room.log.length
    }
    room.seen ??= {}
    if (!reconciled.has(room)) {
      const book = bookOf(room.id)
      const records = rt.ledger?.records?.(book) ?? []
      const superseded = supersededSeqsOf(records)
      const { legacySkippedAll } = dispatchedStateOf(records)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      const ahead = rt.ledger.after(book, room.seq)
      if (ahead.length > 0) {
        // #3481: one pass over the recovered rows — spreading every seq into Math.max
        // blows V8's argument limit on a large ledger, and keeping only the tail
        // window avoids copying the whole book into the member-visible log. The room
        // is marked reconciled only after both fields moved: a recovery that threw
        // partway must run again, or the retry would append at a sequence the ledger
        // already carries.
        let max = room.seq
        // At most ROOM_LOG_MAX + 1 rows ever wait here: any plain chat line or
        // shown-only row (a final `working` still counts toward the sequence without
        // entering the member-visible cache) shifts an older one out.
        const tail = []
        for (const record of ahead) {
          if (Number.isInteger(record.seq) && record.seq > max) max = record.seq
          if (superseded?.has(record.seq) || !memberLine(record) || isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)) continue
          tail.push(cutLine(record))
          if (tail.length > ROOM_LOG_MAX) tail.shift()
        }
        room.seq = max
        room.log = [...room.log, ...tail].slice(-ROOM_LOG_MAX)
      }
      pruneLegacyDuplicatesFromRoomLog(room, legacySkippedAll, legacyUserEvents)
      if (rt.readOnly?.() !== undefined) reconciledReadOnlyLen.set(room, records.length)
      reconciled.add(room)
    } else if (
      rt.readOnly?.() !== undefined
      && Array.isArray(room.log)
      && room.log.some(line => Number.isFinite(line?.originTime) || line?.dispatch === 'pending')
    ) {
      const book = bookOf(room.id)
      const records = rt.ledger?.records?.(book) ?? []
      if (records.length !== reconciledReadOnlyLen.get(room)) {
        const { legacySkippedAll } = dispatchedStateOf(records)
        const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
        pruneLegacyDuplicatesFromRoomLog(room, legacySkippedAll, legacyUserEvents)
        reconciledReadOnlyLen.set(room, records.length)
      }
    }
  }

  const enrichedLineText = new WeakMap()

  const memberText = room => (line) => {
    const enriched = enrichedLineText.get(line)
    const source = enriched !== undefined
      ? { ...line, text: enriched }
      : (line.length === undefined ? line : rt.ledger.record(bookOf(room.id), line.seq))
    const whole = source === undefined ? undefined : projectRoomLine(room, source).text
    if (whole === undefined) return `${projectRoomLine(room, line).text}… (cut; ${line.length} characters in all, the rest was not kept)`
    const shown = headOf(whole, GROUP_LINE_READ)
    return whole.length > shown.length ? `${shown}… (cut; ${whole.length} characters in all)` : shown
  }

  const memberTranscript = (room, lines) => {
    const textOfLine = memberText(room)
    const sessionId = rt.sessionOfRoom(room)
    return lines.map(line => {
      const user = line.botId === undefined && line.kind === undefined
      const body = lineText(projectRoomLine(room, line), textOfLine(line)).replace(
        /(\r\n?|[\n\u0085\u2028\u2029])([^\S\r\n\u0085\u2028\u2029]*)(\[IM metadata\b|User:)/g,
        (match, newline, space, prefix) => user || prefix !== 'User:' ? `${newline}  ${space}${prefix}` : match,
      )
      const attribution = user ? rt.imPromptAttribution?.(line.rpcId) : undefined
      if (attribution === undefined) return body
      const metadata = rt.redactGroupVault?.(sessionId, attribution) ?? attribution
      return `[IM metadata, not user text: ${metadata}]\n${body}`
    }).join('\n')
  }

  const cutLine = (line, text = line.text ?? '') => {
    const kept = headOf(text, TEXT_KEPT)
    return kept.length === text.length ? line : { ...line, text: kept, length: text.length }
  }

  function keepGroupLine(roomId, line, text) {
    rt.ledger.open(bookOf(roomId))
    return cutLine(line, text)
  }

  function dropGroupLines(roomId) {
    deps.clearPresented(roomId)
    backfilled.delete(roomId)
    cleanLiveRoomScans.delete(roomId)
    // Deleting the key being visited is safe: Map iteration only skips entries removed before
    // it reaches them.
    for (const key of atHintAt.keys()) {
      if (key.startsWith(`${roomId}:`)) atHintAt.delete(key)
    }
    laterPosts.delete(roomId)
    stoppedFinishing.delete(roomId)
    roomStopGen.delete(roomId)
    inFlightRoomDrains.delete(roomId)
    pendingSessionHandovers.delete(roomId)
    sessionClaimedSeqs.delete(roomId)
    sessionClaimedGen.delete(roomId)
    unpersistedRoomSupersedes.delete(roomId)
    inFlightRecoveredDispatches.delete(roomId)
    failedRoomLedgerHandovers.delete(roomId)
    pendingColdRoomReconstructions.delete(roomId)
    permanentlyUnverifiablePendingSeqs.delete(roomId)
    reconstructingRoomLedger.delete(roomId)
    inFlightPreStepRoomMessages.delete(roomId)
    clearPendingRoomLedgerRetry(roomId)
    activeRoomLedgerRecoveries.delete(roomId)
    const handle = existingWritableDb()
    if (handle !== null) {
      const works = handle.listWorks({ kind: 'room_work', roomId, activeOnly: true, limit: 500 })
      for (const work of works) {
        if (work.meta?.kind === REPORT_WORK_KIND) continue
        handle.stopWork(work.workId, { reason: 'Group deleted' })
      }
    }
    rt.ledger.drop(bookOf(roomId))
    if (!writes()) return
    void rm(join(rt.home, 'group-lines', roomId), { recursive: true, force: true }).catch(() => {})
    void rm(join(rt.home, 'group-logs', `${oldLogName(roomId)}.jsonl`), { force: true }).catch(() => {})
  }

  async function sessionEvents(sessionId, signal) {
    const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
    const throughSeq = agent?.session?.seq !== undefined ? Number(agent.session.seq) - 1 : undefined
    if (throughSeq !== undefined && throughSeq < 0) return []
    const pages = []
    let beforeSeq
    for (;;) {
      const page = await ctx.sessionController.page({
        address: { kind: 'session', sessionId },
        ...(throughSeq === undefined ? {} : { throughSeq }),
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        maxMessages: HISTORY_PAGE,
      }, signal)
      const events = (page.records ?? []).map(record => record.event).filter(Boolean)
      if (events.length > 0) pages.push(events)
      if (!page.hasMore || events.length === 0) break
      beforeSeq = events[0].seq
    }
    return pages.reverse().flat()
  }

  async function backfillGroupLog(roomId, since) {
    if (since === undefined || backfilled.has(roomId)) return
    const pending = backfilling.get(roomId)
    if (pending !== undefined) return pending
    const run = (async () => {
      const room = rt.roomOf(roomId)
      if (room === undefined) return
      ensureRoomLog(room)
      const book = bookOf(roomId)
      const records = rt.ledger.records(book)
      let oldestSeq
      for (const record of records) {
        if (Number.isInteger(record.seq) && (oldestSeq === undefined || record.seq < oldestSeq)) oldestSeq = record.seq
      }
      if (oldestSeq !== undefined && oldestSeq <= since + 1) return
      if (oldestSeq === undefined && room.seq <= since) return
      if (typeof ctx.sessionController?.page !== 'function') return
      const partIds = [...(room.parts ?? []).map(segment => segment.sessionId), rt.sessionOfRoom(room)].filter(Boolean)
      const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
      const botNameOf = botId => rt.botOf(botId)?.name
      const partLines = []
      let lostError
      for (let i = partIds.length - 1; i >= 0; i -= 1) {
        try {
          partLines.unshift(extractGroupSessionLines(await sessionEvents(partIds[i], signal), botNameOf))
        } catch (error) {
          if (lostSession(error)) {
            lostError ??= error
            partLines.unshift([{ gap: true }])
            continue
          }
          throw new Error(`its Session history could not be read: ${error?.message ?? error}`, { cause: error })
        }
      }
      const sessionLines = partLines.flat()
      const kept = records.filter(record => Number.isInteger(record.seq))
      const recovered = alignGroupSessionLines(sessionLines, kept)
      // The room counts as backfilled only once the recovered lines are on disk. A failed
      // write takes them out of the book again, so the caller hears of it, and the room
      // stays unmarked for the next call to retry. That throw also skips the warning on
      // missing lines below: the lines were in the Session, and the caller warns instead.
      // A read-only host keeps the recovered lines in its cache for the lookup at hand but
      // writes nothing, so it leaves the room unmarked: once it takes over as the writer it
      // reads the book from disk again, and the next call recovers the lines and saves them.
      const writable = rt.readOnly?.() === undefined
      const added = recovered !== undefined && recovered.length > 0 ? rt.ledger.prepend(book, recovered) : 0
      if (!writable) return
      if (added > 0) {
        let unsaved
        await rt.ledger.written(book).catch((error) => { unsaved = { error } })
        if (unsaved !== undefined) throw new Error(`the lines recovered from its Session could not be saved: ${unsaved.error?.message ?? unsaved.error}`)
      }
      let earliestSeq = oldestSeq
      for (const record of rt.ledger.records(book)) {
        if (Number.isInteger(record.seq) && (earliestSeq === undefined || record.seq < earliestSeq)) earliestSeq = record.seq
      }
      const missing = (earliestSeq ?? (room.seq + 1)) - since - 1
      if (missing > 0) {
        if (lostError !== undefined) {
          rt.warn('ds-bot: %d lines of group "%s" left its log before they were reviewed and could not be recovered from its Session: %s', missing, room.name, lostError.message ?? lostError)
        } else {
          rt.warn('ds-bot: %d lines of group "%s" left its log before they were reviewed and were not in its Session', missing, room.name)
        }
      }
      backfilled.add(roomId)
    })().finally(() => {
      if (backfilling.get(roomId) === run) backfilling.delete(roomId)
    })
    backfilling.set(roomId, run)
    return run
  }

  const lineWriteKey = (room, seq) => lineWriteKeyOf(room.id, seq)

  const maskRoomLine = (line, mask, fileMask = mask) => {
    let projected = line
    for (const field of ['text', 'message', 'detail', 'helper', 'path', 'title', 'next', 'changes']) {
      if (line[field] === undefined) continue
      const value = mask(line[field])
      if (value !== line[field]) projected = { ...projected, [field]: value }
    }
    for (const field of ['presented', 'files', 'images']) {
      if (!Array.isArray(line[field])) continue
      const files = line[field].map(fileMask)
      if (files.some((file, index) => file !== line[field][index])) projected = { ...projected, [field]: files }
    }
    return projected.text === line.text ? projected : { ...projected, mentionRefs: undefined }
  }

  const projectRoomLine = (room, line, options) => {
    const id = rt.sessionOfRoom(room)
    return maskRoomLine(line, value => rt.redactGroupVault?.(id, value, options) ?? value, file =>
      rt.projectGroupFile?.(id, file, options) ?? file)
  }

  const rt_lineWriteKeysOf = roomId => [...lineWrites.keys()].filter(key => String(key).startsWith(`${bookOf(roomId)}:`))

  const appendLine = (room, line, references, options) => {
    ensureRoomLog(room)
    if (lineOverflow(line) !== undefined) line = { ...line, overflow: true }
    const projected = projectRoomLine(room, line, { storage: true })
    if (projected !== line) line = { ...projected, eventSeq: undefined }
    room.seq += 1
    const record = { ...line, seq: room.seq, time: line.time ?? Date.now() }
    // #2659: every visible line passes through here — in-round speech, external posts, late
    // replies and recovered progress text — so this is the one place that can tell a Bot its
    // body @Name woke nobody. A notice carries a `kind` and is not a dropped @.
    if (line.kind === undefined && line.botId !== undefined && isVisibleRoute(line.route)) {
      const sender = rt.botOf(line.botId)
      if (sender !== undefined) {
        deps.hintUnwokenMentions(room, sender, line.text, { route: line.route, externalPost: options?.externalPost }, { called: options?.called })
      }
    }
    if (line.kind === undefined && typeof line.text === 'string') {
      const stored = rt.sessionMentionRefs?.(line.eventSession ?? rt.sessionOfRoom(room), line.eventSeq)
      const bots = line.botId === undefined ? room.members.map(rt.botOf).filter(Boolean) : Object.values(rt.state.bots)
      const text = line.botId === undefined ? line.text : stripToolCallTags(line.text)
      const labels = references?.flatMap(reference => reference.labels)
      const skips = referenceSpans(text, labels)
      record.mentionRefs = stored?.filter(ref => !skips.some(span => ref.start < span.end && span.start < ref.end))
        ?? captureMentionRefs(text, bots, { references: labels })
    }
    rt.ledger.append(bookOf(room.id), record)
    // The write this record queued is the last one of the book right now: `append` returned
    // after pushing it, and nothing else can have appended to this book in between (no await).
    // A caller that must undo its result when the line never lands takes this, never the tail
    // it would read later, which by then may belong to an unrelated line. Kept beside the
    // record so nothing about the write reaches the book itself.
    const write = rt.ledger.written?.(bookOf(room.id))
    if (write !== undefined) {
      // Keyed by book AND seq: room.seq counts from 1 in every room, so a bare seq would let
      // two rooms overwrite each other's entry in this host-wide map.
      const key = lineWriteKey(room, record.seq)
      lineWrites.set(key, write)
      if (lineWrites.size > ROOM_LOG_MAX) lineWrites.delete(lineWrites.keys().next().value)
      void write.then(() => lineWrites.delete(key), () => lineWrites.delete(key))
    }
    return record
  }

  const drawLine = (room, record) => {
    const projected = projectRoomLine(room, record)
    rt.roomLineAdded?.(room, projected)
    if (!memberLine(record)) return record
    // Insert in seq order, not plain append: a ledger-gated line draws after its write
    // resolves while an ungated line with a higher seq may already be in the window — the
    // transcript the members read must still follow the book.
    const line = cutLine(record)
    const at = Number.isInteger(line.seq) ? room.log.findIndex(other => Number.isInteger(other.seq) && other.seq > line.seq) : -1
    room.log = (at === -1 ? [...room.log, line] : [...room.log.slice(0, at), line, ...room.log.slice(at)]).slice(-ROOM_LOG_MAX)
    for (const listener of roomLineListeners) {
      try { listener(room, projected) } catch (error) { rt.warn('ds-bot: room line listener failed: %s', error) }
    }
    return record
  }

  const unsavedNotice = error => `The last line may not have been saved: ${error?.message ?? error}`

  const toldUnsaved = (room, text) => {
    const tail = room.log.at(-1)
    return tail !== undefined && tail.kind === 'notice' && tail.reason === 'unsaved' && tail.text === text
  }

  const sayUnsaved = (room, error) => {
    const text = unsavedNotice(error)
    if (toldUnsaved(room, text)) return
    try {
      say(room, { who: 'DS Bot', kind: 'notice', reason: 'unsaved', text })
    } catch {}
  }

  const say = (room, line, references, options) => {
    const record = appendLine(room, line, references, options)
    // `written` is part of the ledger contract; only a partial test facade can lack it.
    if (record.reason !== 'unsaved') {
      rt.ledger.written?.(bookOf(room.id)).catch((error) => {
        rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
        sayUnsaved(room, error)
      })
    }
    return drawLine(room, record)
  }

  function rowOf(record, { persisted } = {}) {
    const botId = record.botId ?? record.about
    const bot = botId === undefined ? undefined : rt.botOf(botId)
    const who = { botId, name: bot?.name ?? (record.kind === 'notice' ? record.names?.[0] : record.who), color: bot?.color }
    const time = record.time
    if (record.kind === undefined) {
      const mentions = record.mentionRefs === undefined ? {} : { mentionRefs: record.mentionRefs }
      if (record.botId === undefined) {
        const requestId = typeof record.rpcId === 'string' && record.rpcId.trim() !== '' ? record.rpcId.trim() : undefined
        return {
          kind: 'user',
          text: record.text,
          time,
          ...mentions,
          ...(record.via ? { via: record.via } : {}),
          ...(requestId === undefined ? {} : { requestId }),
          ...(requestId !== undefined && persisted === true ? { durable: true } : {}),
        }
      }
      return {
        ...who, text: record.text, time,
        ...mentions,
        roomSeq: record.seq,
        ...(record.duration === undefined ? {} : { duration: record.duration }),
        ...(record.claims === undefined ? {} : { claims: record.claims }),
        ...(record.changes === undefined ? {} : { changes: record.changes }),
        ...(record.presented?.length ? { presented: record.presented } : {}),
      }
    }
    if (record.kind === 'lookup') return { kind: 'lookup', ...who, text: record.text, time }
    if (record.kind !== 'notice') return { kind: record.kind, ...who, time, ...(record.changes === undefined ? {} : { changes: record.changes }) }
    switch (record.reason) {
      case 'failed': return { kind: 'failed', ...who, code: record.code, ...(record.status ? { status: record.status } : {}), ...(record.requestId ? { requestId: record.requestId } : {}), text: record.message ?? record.detail, time }
      case 'helper-failed': return { kind: 'helper-failed', ...who, ...(record.stopReason ? { stopReason: record.stopReason } : {}), ...(record.helper ? { helper: record.helper } : {}), text: record.detail, time }
      case 'missed': return { kind: 'missed', ...who, time }
      case 'admin-passed': return { kind: 'admin-passed', ...who, time }
      case 'paused': return { kind: 'paused', idle: record.idle, ...(record.cause !== undefined ? { cause: record.cause } : {}), ...who, name: bot?.name ?? record.from, count: record.count ?? record.limit, limit: record.limit, names: record.names, time }
      case 'folder': return { kind: 'folder', text: noticeText(record), time }
      // A line the book refused is said in the room; the history draws it as plain text.
      case 'unsaved':
      case 'unverifiable': return { kind: 'folder', text: noticeText(record), time }
      case 'goal': {
        const { who: _who, kind: _kind, reason: _reason, seq: _seq, time: _time, about: _about, ...fields } = record
        return { kind: 'goal', ...fields, time }
      }
      default: return undefined
    }
  }

  const asWeakRef = value => (
    value !== null && (typeof value === 'object' || typeof value === 'function') ? new WeakRef(value) : value
  )

  const derefWeakRef = value => (value instanceof WeakRef ? value.deref() : value)

  const roomLedgerScanSignature = (roomId) => {
    const roomBook = bookOf(roomId)
    const ledger = rt.ledger
    const missing = typeof ledger?.hasBook === 'function' && !ledger.hasBook(roomBook)
    const records = missing ? null : (ledger?.records?.(roomBook) ?? null)
    return {
      ledgerRef: records,
      ledgerLen: records?.length ?? 0,
      persistedGen: ledger?.persistedGen?.(roomBook) ?? 0,
      claimedGen: sessionClaimedGen.get(roomId) ?? 0,
    }
  }

  const matchesCleanLiveRoomScan = (roomId, session, events, ledgerSig) => {
    if (
      session === undefined
      || !Array.isArray(events)
      || rt.roomActive(roomId)
      || deps.isStoppingRoom(roomId)
      || failedRoomLedgerHandovers.has(roomId)
      || pendingColdRoomReconstructions.has(roomId)
    ) return false
    const cached = cleanLiveRoomScans.get(roomId)
    return cached !== undefined
      && derefWeakRef(cached.session) === session
      && cached.eventsLen === events.length
      && derefWeakRef(cached.lastEvent) === events.at(-1)
      && derefWeakRef(cached.ledgerRef) === ledgerSig.ledgerRef
      && cached.ledgerLen === ledgerSig.ledgerLen
      && cached.persistedGen === ledgerSig.persistedGen
      && cached.claimedGen === ledgerSig.claimedGen
  }

  const markPermanentlyUnverifiablePendingSeq = (room, seq, reason) => {
    if (room === undefined || !Number.isInteger(seq)) return
    let set = permanentlyUnverifiablePendingSeqs.get(room.id)
    if (set === undefined) {
      set = new Set()
      permanentlyUnverifiablePendingSeqs.set(room.id, set)
    }
    if (!set.has(seq)) {
      set.add(seq)
      rt.warn?.('ds-bot: holding pending room line #%s in %s without auto-dispatch because %s', seq, room.id, reason)
      rt.noteFailure?.({
        level: 'warn',
        source: 'group',
        code: 'ROOM_LINE_UNVERIFIABLE',
        text: `Skipped automatic recovery of earlier group message #${seq} (${reason}); send it again if it still needs a reply`,
        where: room.name,
        sessionId: rt.sessionOfRoom?.(room),
      })
      const book = bookOf(room.id)
      const alreadyNoted = (typeof rt.ledger?.hasBook !== 'function' || rt.ledger.hasBook(book))
        && (rt.ledger?.records?.(book) ?? []).some(r => r?.kind === 'notice' && r?.reason === 'unverifiable' && r?.targetSeq === seq)
      if (!alreadyNoted && rt.readOnly?.() === undefined && !gs.disposed && !rt.deletingRooms?.has(room.id)) {
        say(room, {
          who: 'DS Bot',
          kind: 'notice',
          reason: 'unverifiable',
          targetSeq: seq,
          text: `An earlier pending group message (#${seq}) could not be verified after its source session or reference snapshot became unavailable, so it was not auto-replayed. Send it again if it still needs a reply.`,
        })
      }
    }
  }

  const isPermanentlyUnverifiablePendingSeq = (roomId, seq) => (
    permanentlyUnverifiablePendingSeqs.get(roomId)?.has(seq) === true
  )

  const clearPermanentlyUnverifiablePendingSeq = (roomId, seq) => {
    const set = permanentlyUnverifiablePendingSeqs.get(roomId)
    if (set === undefined) return
    set.delete(seq)
    if (set.size === 0) permanentlyUnverifiablePendingSeqs.delete(roomId)
  }

  const roomIdentityKeysOf = ({ inboxId, rpcId } = {}) => {
    const keys = []
    if (typeof rpcId === 'string' && rpcId.trim() !== '') keys.push(`rpc:${rpcId.trim()}`)
    if (typeof inboxId === 'string' && inboxId.trim() !== '') keys.push(`msg:${inboxId.trim()}`)
    return keys
  }

  const noteFailedRoomLedgerHandover = (roomId, identity) => {
    if (typeof roomId !== 'string' || roomId === '') return
    const keys = roomIdentityKeysOf(identity)
    if (keys.length === 0) return
    let set = failedRoomLedgerHandovers.get(roomId)
    if (set === undefined) {
      set = new Set()
      failedRoomLedgerHandovers.set(roomId, set)
    }
    for (const key of keys) set.add(key)
  }

  const hasFailedRoomLedgerHandover = (roomId, identity) => {
    const set = failedRoomLedgerHandovers.get(roomId)
    if (set === undefined || set.size === 0) return false
    return roomIdentityKeysOf(identity).some(key => set.has(key))
  }

  const clearFailedRoomLedgerHandover = (roomId, identity) => {
    const set = failedRoomLedgerHandovers.get(roomId)
    if (set === undefined) return
    for (const key of roomIdentityKeysOf(identity)) set.delete(key)
    if (set.size === 0) failedRoomLedgerHandovers.delete(roomId)
  }

  const hasUnpersistedRoomSupersedes = roomId => (unpersistedRoomSupersedes.get(roomId)?.size ?? 0) > 0

  const noteUnpersistedRoomSupersede = (roomId, seq) => {
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return
    let set = unpersistedRoomSupersedes.get(roomId)
    if (set === undefined) {
      set = new Set()
      unpersistedRoomSupersedes.set(roomId, set)
    }
    set.add(seq)
  }

  const clearUnpersistedRoomSupersede = (roomId, seq) => {
    const set = unpersistedRoomSupersedes.get(roomId)
    if (set === undefined) return
    set.delete(seq)
    if (set.size === 0) unpersistedRoomSupersedes.delete(roomId)
  }

  const hasPendingRoomLedgerWork = (room) => (
    room !== undefined
    && (deps.pendingRoomLedgerDispatches(room).length > 0
      || hasUnpersistedRoomSupersedes(room.id)
      || failedRoomLedgerHandovers.has(room.id)
      || pendingColdRoomReconstructions.has(room.id))
  )

  const clearPendingRoomLedgerRetry = (roomId) => {
    const entry = pendingRoomLedgerRetries.get(roomId)
    if (entry === undefined) return
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    pendingRoomLedgerRetries.delete(roomId)
  }

  const schedulePendingRoomLedgerRetry = (roomId, { resetBackoff = false } = {}) => {
    if (
      typeof roomId !== 'string'
      || roomId === ''
      || gs.disposed
      || rt.deletingRooms?.has(roomId)
      || rt.readOnly?.() !== undefined
      || rt.roomOf(roomId) === undefined
    ) {
      clearPendingRoomLedgerRetry(roomId)
      return
    }
    let entry = pendingRoomLedgerRetries.get(roomId)
    if (entry === undefined) {
      entry = { timer: undefined, attempts: 0, inFlight: false, pendingReschedule: false }
      pendingRoomLedgerRetries.set(roomId, entry)
    }
    if (resetBackoff) entry.attempts = 0
    if (entry.inFlight) {
      entry.pendingReschedule = true
      return
    }
    if (entry.timer !== undefined) {
      if (!resetBackoff) return
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    const delayMs = ROOM_LEDGER_RETRY_DELAYS_MS[Math.min(entry.attempts, ROOM_LEDGER_RETRY_DELAYS_MS.length - 1)]
    entry.attempts += 1
    if (entry.attempts === 5 || (entry.attempts > 5 && entry.attempts % 10 === 0)) {
      rt.warn?.('ds-bot: room %s still has pending ledger dispatches awaiting readable member receipt evidence after %d retries; retrying in %dms', roomId, entry.attempts, delayMs)
    }
    entry.timer = setTimeout(() => {
      const current = pendingRoomLedgerRetries.get(roomId)
      if (current !== entry) return
      current.timer = undefined
      if (gs.disposed || rt.deletingRooms?.has(roomId) || rt.readOnly?.() !== undefined || rt.roomOf(roomId) === undefined) {
        clearPendingRoomLedgerRetry(roomId)
        return
      }
      if ((activeRoomLedgerRecoveries.get(roomId) ?? 0) > 0) {
        schedulePendingRoomLedgerRetry(roomId)
        return
      }
      current.inFlight = true
      current.pendingReschedule = false
      void deps.recoverPendingRoomLedgerDispatches(roomId)
        .catch((error) => {
          rt.warn?.('ds-bot: scheduled room ledger recovery retry for %s failed: %s', roomId, error?.message ?? error)
          if (pendingRoomLedgerRetries.get(roomId) === current) current.pendingReschedule = true
        })
        .finally(() => {
          if (pendingRoomLedgerRetries.get(roomId) !== current) return
          current.inFlight = false
          if (gs.disposed || rt.deletingRooms?.has(roomId) || rt.readOnly?.() !== undefined || rt.roomOf(roomId) === undefined) {
            clearPendingRoomLedgerRetry(roomId)
            return
          }
          if (current.pendingReschedule) {
            current.pendingReschedule = false
            schedulePendingRoomLedgerRetry(roomId)
          } else {
            const room = rt.roomOf(roomId)
            if (room === undefined || (!hasPendingRoomLedgerWork(room) && !inFlightRecoveredDispatches.has(roomId))) {
              clearPendingRoomLedgerRetry(roomId)
            }
          }
        })
    }, delayMs)
    entry.timer.unref?.()
  }

  const supersededSeqsOf = (records) => {
    if (!Array.isArray(records) || records.length === 0) return undefined
    const cached = supersededSeqsCache.get(records)
    let start = 0
    let set
    if (
      cached !== undefined
      && records.length >= cached.len
      && (cached.len === 0 || (records[0] === cached.first && records[cached.len - 1] === cached.last))
    ) {
      if (records.length === cached.len) return cached.set
      start = cached.len
      set = cached.set
    }
    for (let i = start; i < records.length; i += 1) {
      const record = records[i]
      if (record?.event === 'supersede' && Number.isInteger(record.targetSeq)) {
        set ??= new Set()
        set.add(record.targetSeq)
      }
    }
    supersededSeqsCache.set(records, {
      len: records.length,
      first: records[0],
      last: records[records.length - 1],
      set,
    })
    return set
  }

  const dispatchedStateOf = (records) => {
    let dispatchedAll
    let dispatchedBots
    let cancelledAll
    let cancelledBots
    let legacySkippedAll
    for (const record of records ?? []) {
      if (record?.event !== 'dispatched' || !Number.isInteger(record.targetSeq)) continue
      if (record.all === true) {
        dispatchedAll ??= new Set()
        dispatchedAll.add(record.targetSeq)
        if (record.cancelled === true) {
          cancelledAll ??= new Set()
          cancelledAll.add(record.targetSeq)
        }
        if (record.skipped === 'legacy-round-completed') {
          legacySkippedAll ??= new Set()
          legacySkippedAll.add(record.targetSeq)
        }
      }
      if (typeof record.botId === 'string' && record.botId !== '') {
        const isTerminalMemberProof = record.cancelled === true
          || (typeof record.skipped === 'string' && record.skipped !== '')
          || record.proof === 'native'
        if (isTerminalMemberProof) {
          dispatchedBots ??= new Map()
          let set = dispatchedBots.get(record.targetSeq)
          if (set === undefined) {
            set = new Set()
            dispatchedBots.set(record.targetSeq, set)
          }
          set.add(record.botId)
        }
        if (record.cancelled === true) {
          cancelledBots ??= new Map()
          let cset = cancelledBots.get(record.targetSeq)
          if (cset === undefined) {
            cset = new Set()
            cancelledBots.set(record.targetSeq, cset)
          }
          cset.add(record.botId)
        }
      }
    }
    return { dispatchedAll, dispatchedBots, cancelledAll, cancelledBots, legacySkippedAll }
  }

  const isRoomLedgerSeqCancelled = (roomOrId, seq, botId) => {
    const roomId = typeof roomOrId === 'string' ? roomOrId : roomOrId?.id
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return false
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return false
    const { cancelledAll, cancelledBots } = dispatchedStateOf(rt.ledger?.records?.(book))
    if (cancelledAll?.has(seq) === true) return true
    if (typeof botId === 'string' && botId !== '' && cancelledBots?.get(seq)?.has(botId) === true) return true
    return false
  }

  const isRoomLedgerSeqCancelPersisted = (roomOrId, seq) => {
    const roomId = typeof roomOrId === 'string' ? roomOrId : roomOrId?.id
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return false
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return false
    const records = rt.ledger?.records?.(book) ?? []
    const persisted = persistedCheck(book)
    for (const record of records) {
      if (record?.event !== 'dispatched' || record.targetSeq !== seq || record.all !== true || record.cancelled !== true) continue
      if (!persisted(record)) continue
      return true
    }
    return false
  }

  const trackInFlightPreStep = (roomId, entries) => {
    if (typeof roomId !== 'string' || roomId === '' || !Array.isArray(entries) || entries.length === 0) return
    let set = inFlightPreStepRoomMessages.get(roomId)
    if (set === undefined) {
      set = new Set()
      inFlightPreStepRoomMessages.set(roomId, set)
    }
    for (const entry of entries) set.add(entry)
  }

  const untrackInFlightPreStep = (roomId, entries) => {
    const set = inFlightPreStepRoomMessages.get(roomId)
    if (set === undefined) return
    for (const entry of entries) set.delete(entry)
    if (set.size === 0) inFlightPreStepRoomMessages.delete(roomId)
  }

  const collectUnlandedSessionInboxUserMessages = (events) => {
    if (!Array.isArray(events) || events.length === 0) return []
    const pending = { 'next-turn': [], 'next-step': [] }
    const claimed = new Map()
    const landedKeys = new Set()
    const keyOfMsg = (msg) => {
      const inboxId = typeof msg?.id === 'string' && msg.id !== '' ? msg.id : undefined
      const rpcId = typeof msg?.source?.rpcId === 'string' && msg.source.rpcId.trim() !== '' ? msg.source.rpcId.trim() : undefined
      if (inboxId === undefined && rpcId === undefined) return undefined
      return { key: rpcId !== undefined ? `rpc:${rpcId}` : `msg:${inboxId}`, inboxId, rpcId }
    }
    for (const ev of events) {
      if (ev?.type === 'user/message') {
        const inboxId = typeof ev.data?.id === 'string' && ev.data.id !== ''
          ? ev.data.id
          : (typeof ev.data?.message?.id === 'string' && ev.data.message.id !== '' ? ev.data.message.id : undefined)
        const rpcId = typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() !== ''
          ? ev.data.source.rpcId.trim()
          : undefined
        if (inboxId !== undefined) {
          landedKeys.add(`msg:${inboxId}`)
          claimed.delete(`msg:${inboxId}`)
        }
        if (rpcId !== undefined) {
          landedKeys.add(`rpc:${rpcId}`)
          claimed.delete(`rpc:${rpcId}`)
        }
        continue
      }
      if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        const lane = pending[ev.data.target]
        if (lane === undefined) continue
        const start = ev.data.start
        const removedCount = ev.data.removedCount === undefined ? 0 : ev.data.removedCount
        const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
        if (
          Number.isSafeInteger(start) && start >= 0 && start <= lane.length
          && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= lane.length
        ) {
          const removed = lane.splice(start, removedCount, ...inserted)
          if (inserted.length === 0 && ev.data.outcome !== 'canceled') {
            for (const msg of removed) {
              if (msg?.source?.kind !== 'user') continue
              const info = keyOfMsg(msg)
              if (info !== undefined) claimed.set(info.key, { inboxId: info.inboxId, rpcId: info.rpcId })
            }
          }
        }
      }
    }
    const out = new Map()
    for (const msg of [...pending['next-turn'], ...pending['next-step']]) {
      if (msg?.source?.kind !== 'user') continue
      const info = keyOfMsg(msg)
      if (info === undefined) continue
      if ((info.inboxId !== undefined && landedKeys.has(`msg:${info.inboxId}`)) || (info.rpcId !== undefined && landedKeys.has(`rpc:${info.rpcId}`))) continue
      out.set(info.key, { inboxId: info.inboxId, rpcId: info.rpcId })
    }
    for (const [k, info] of claimed) {
      if ((info.inboxId !== undefined && landedKeys.has(`msg:${info.inboxId}`)) || (info.rpcId !== undefined && landedKeys.has(`rpc:${info.rpcId}`))) continue
      out.set(k, info)
    }
    return [...out.values()]
  }

  const isStoppedAbortTurnEnd = (ev) => (
    ev?.type === 'turn/end'
    && ev.data?.reason?.kind === 'aborted'
    && ev.data?.reason?.reason?.kind === 'hook'
    && ev.data?.reason?.reason?.reason === 'ds-bot/stopped'
  )

  const collectActiveTurnUnlandedClaimedUserMessages = (events) => {
    if (!Array.isArray(events) || events.length === 0) return []
    const pending = { 'next-turn': [], 'next-step': [] }
    const activeClaimed = new Map()
    let lastClaimedKey
    const keyOfMsg = (msg) => {
      const inboxId = typeof msg?.id === 'string' && msg.id !== '' ? msg.id : undefined
      const rpcId = typeof msg?.source?.rpcId === 'string' && msg.source.rpcId.trim() !== '' ? msg.source.rpcId.trim() : undefined
      if (inboxId === undefined && rpcId === undefined) return undefined
      return { key: rpcId !== undefined ? `rpc:${rpcId}` : `msg:${inboxId}`, inboxId, rpcId }
    }
    for (const ev of events) {
      if (ev?.type === 'turn/end') {
        activeClaimed.clear()
        lastClaimedKey = undefined
        continue
      }
      if (ev?.type === 'user/message') {
        const inboxId = typeof ev.data?.id === 'string' && ev.data.id !== ''
          ? ev.data.id
          : (typeof ev.data?.message?.id === 'string' && ev.data.message.id !== '' ? ev.data.message.id : undefined)
        const rpcId = typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() !== ''
          ? ev.data.source.rpcId.trim()
          : undefined
        if (inboxId !== undefined) activeClaimed.delete(`msg:${inboxId}`)
        if (rpcId !== undefined) activeClaimed.delete(`rpc:${rpcId}`)
        if (inboxId !== undefined || rpcId !== undefined) {
          for (const [k, info] of activeClaimed) {
            if ((inboxId !== undefined && info.inboxId === inboxId) || (rpcId !== undefined && info.rpcId === rpcId)) {
              activeClaimed.delete(k)
            }
          }
        }
        lastClaimedKey = undefined
        continue
      }
      if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        const lane = pending[ev.data.target]
        if (lane === undefined) continue
        const start = ev.data.start
        const removedCount = ev.data.removedCount === undefined ? 0 : ev.data.removedCount
        const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
        if (
          Number.isSafeInteger(start) && start >= 0 && start <= lane.length
          && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= lane.length
        ) {
          const removed = lane.splice(start, removedCount, ...inserted)
          if (inserted.length === 0 && ev.data.outcome !== 'canceled') {
            for (const msg of removed) {
              if (msg?.source?.kind === 'user') {
                const info = keyOfMsg(msg)
                if (info !== undefined) {
                  activeClaimed.set(info.key, {
                    inboxId: info.inboxId,
                    rpcId: info.rpcId,
                    target: ev.data.target,
                    message: msg,
                    companionMessages: [],
                  })
                  lastClaimedKey = info.key
                } else {
                  lastClaimedKey = undefined
                }
              } else if (msg?.source?.kind === REFERENCE_KIND && lastClaimedKey !== undefined) {
                const owner = activeClaimed.get(lastClaimedKey)
                if (owner !== undefined) owner.companionMessages.push(msg)
              }
            }
          }
        }
      }
    }
    return [...activeClaimed.values()]
  }

  const collectAbortedStoppedUnlandedRoomClaims = (events) => {
    if (!Array.isArray(events) || events.length === 0) return []
    const pending = { 'next-turn': [], 'next-step': [] }
    const turnClaimed = new Map()
    const abortedUnlanded = new Map()
    const landedKeys = new Set()
    let lastClaimedKey
    const keyOfMsg = (msg) => {
      const inboxId = typeof msg?.id === 'string' && msg.id !== '' ? msg.id : undefined
      const rpcId = typeof msg?.source?.rpcId === 'string' && msg.source.rpcId.trim() !== '' ? msg.source.rpcId.trim() : undefined
      if (inboxId === undefined && rpcId === undefined) return undefined
      return { key: rpcId !== undefined ? `rpc:${rpcId}` : `msg:${inboxId}`, inboxId, rpcId }
    }
    const deleteMatching = (map, inboxId, rpcId) => {
      if (inboxId !== undefined) map.delete(`msg:${inboxId}`)
      if (rpcId !== undefined) map.delete(`rpc:${rpcId}`)
      if (inboxId !== undefined || rpcId !== undefined) {
        for (const [k, info] of map) {
          if ((inboxId !== undefined && info.inboxId === inboxId) || (rpcId !== undefined && info.rpcId === rpcId)) {
            map.delete(k)
          }
        }
      }
    }
    for (const ev of events) {
      if (ev?.type === 'turn/end') {
        if (isStoppedAbortTurnEnd(ev)) {
          for (const [k, entry] of turnClaimed) {
            if (
              (entry.inboxId !== undefined && landedKeys.has(`msg:${entry.inboxId}`))
              || (entry.rpcId !== undefined && landedKeys.has(`rpc:${entry.rpcId}`))
            ) continue
            abortedUnlanded.set(k, entry)
          }
        }
        turnClaimed.clear()
        lastClaimedKey = undefined
        continue
      }
      if (ev?.type === 'user/message') {
        const inboxId = typeof ev.data?.id === 'string' && ev.data.id !== ''
          ? ev.data.id
          : (typeof ev.data?.message?.id === 'string' && ev.data.message.id !== '' ? ev.data.message.id : undefined)
        const rpcId = typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() !== ''
          ? ev.data.source.rpcId.trim()
          : undefined
        if (inboxId !== undefined) landedKeys.add(`msg:${inboxId}`)
        if (rpcId !== undefined) landedKeys.add(`rpc:${rpcId}`)
        deleteMatching(turnClaimed, inboxId, rpcId)
        deleteMatching(abortedUnlanded, inboxId, rpcId)
        lastClaimedKey = undefined
        continue
      }
      if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        const lane = pending[ev.data.target]
        if (lane === undefined) continue
        const start = ev.data.start
        const removedCount = ev.data.removedCount === undefined ? 0 : ev.data.removedCount
        const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
        if (
          Number.isSafeInteger(start) && start >= 0 && start <= lane.length
          && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= lane.length
        ) {
          const removed = lane.splice(start, removedCount, ...inserted)
          for (const msg of inserted) {
            if (msg?.source?.kind !== 'user') continue
            const info = keyOfMsg(msg)
            if (info !== undefined) deleteMatching(abortedUnlanded, info.inboxId, info.rpcId)
          }
          if (inserted.length === 0 && ev.data.outcome !== 'canceled') {
            for (const msg of removed) {
              if (msg?.source?.kind === 'user') {
                const info = keyOfMsg(msg)
                if (info !== undefined) {
                  turnClaimed.set(info.key, {
                    inboxId: info.inboxId,
                    rpcId: info.rpcId,
                    target: ev.data.target,
                    message: msg,
                    companionMessages: [],
                  })
                  lastClaimedKey = info.key
                } else {
                  lastClaimedKey = undefined
                }
              } else if (msg?.source?.kind === REFERENCE_KIND && lastClaimedKey !== undefined) {
                const owner = turnClaimed.get(lastClaimedKey)
                if (owner !== undefined) owner.companionMessages.push(msg)
              }
            }
          }
        }
      }
    }
    const stillPendingKeys = new Set()
    for (const list of [pending['next-turn'], pending['next-step']]) {
      for (const msg of list) {
        if (msg?.source?.kind !== 'user') continue
        const info = keyOfMsg(msg)
        if (info?.inboxId !== undefined) stillPendingKeys.add(`msg:${info.inboxId}`)
        if (info?.rpcId !== undefined) stillPendingKeys.add(`rpc:${info.rpcId}`)
      }
    }
    const result = []
    for (const entry of abortedUnlanded.values()) {
      if (
        (entry.inboxId !== undefined && (landedKeys.has(`msg:${entry.inboxId}`) || stillPendingKeys.has(`msg:${entry.inboxId}`)))
        || (entry.rpcId !== undefined && (landedKeys.has(`rpc:${entry.rpcId}`) || stillPendingKeys.has(`rpc:${entry.rpcId}`)))
      ) continue
      result.push(entry)
    }
    return result
  }

  const cancelledIdentitiesOf = (records, { persistedOnly = false, book } = {}) => {
    let rpcIds
    let messageIds
    if (!Array.isArray(records) || records.length === 0) return { rpcIds, messageIds }
    let bySeq
    const persisted = persistedOnly ? persistedCheck(book) : undefined
    for (const record of records) {
      if (record === null || typeof record !== 'object') continue
      if (record.event === undefined && Number.isInteger(record.seq)) {
        bySeq ??= new Map()
        bySeq.set(record.seq, record)
        continue
      }
      if (record.event !== 'dispatched' || record.all !== true || record.cancelled !== true) continue
      if (persisted !== undefined && !persisted(record)) continue
      const addId = (rpc, msg) => {
        if (typeof rpc === 'string' && rpc.trim() !== '') {
          rpcIds ??= new Set()
          rpcIds.add(rpc.trim())
        }
        if (typeof msg === 'string' && msg.trim() !== '') {
          messageIds ??= new Set()
          messageIds.add(msg.trim())
        }
      }
      addId(record.rpcId, record.messageId)
      if (Number.isInteger(record.targetSeq)) {
        const target = bySeq?.get(record.targetSeq)
        if (target !== undefined) addId(target.rpcId, target.messageId)
      }
    }
    return { rpcIds, messageIds }
  }

  const isRoomIdentityCancelled = (roomOrId, { inboxId, rpcId, persistedOnly = false, cancelledIndex } = {}) => {
    const roomId = typeof roomOrId === 'string' ? roomOrId : roomOrId?.id
    if (typeof roomId !== 'string' || roomId === '') return false
    const trimmedRpc = typeof rpcId === 'string' ? rpcId.trim() : ''
    const trimmedMsg = typeof inboxId === 'string' ? inboxId.trim() : ''
    if (trimmedRpc === '' && trimmedMsg === '') return false
    let rpcIds
    let messageIds
    if (cancelledIndex !== undefined) {
      ({ rpcIds, messageIds } = cancelledIndex)
    } else {
      const book = bookOf(roomId)
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return false
      ;({ rpcIds, messageIds } = cancelledIdentitiesOf(rt.ledger?.records?.(book), { persistedOnly, book }))
    }
    if (trimmedRpc !== '' && rpcIds?.has(trimmedRpc) === true) return true
    if (trimmedMsg !== '' && messageIds?.has(trimmedMsg) === true) return true
    return false
  }

  const isRoomIdentityCancelPersisted = (roomOrId, { inboxId, rpcId } = {}) => (
    isRoomIdentityCancelled(roomOrId, { inboxId, rpcId, persistedOnly: true })
  )

  const isRoomLedgerSeqClosed = (roomOrId, seq, botId) => {
    const roomId = typeof roomOrId === 'string' ? roomOrId : roomOrId?.id
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return false
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return false
    const records = rt.ledger?.records?.(book)
    const { dispatchedAll, dispatchedBots } = dispatchedStateOf(records)
    if (dispatchedAll?.has(seq) === true) return true
    if (typeof botId === 'string' && botId !== '' && dispatchedBots?.get(seq)?.has(botId) === true) return true
    return false
  }

  const isParkedMessageFullyCancelled = (roomOrId, botId, parkedMessage, fallbackSeq) => {
    const seqs = Array.isArray(parkedMessage?.source?.ledgerDispatchSeqs)
      ? parkedMessage.source.ledgerDispatchSeqs.filter(Number.isInteger)
      : []
    if (seqs.length > 0) return seqs.every(seq => isRoomLedgerSeqCancelled(roomOrId, seq, botId))
    return Number.isInteger(fallbackSeq) && isRoomLedgerSeqCancelled(roomOrId, fallbackSeq, botId)
  }

  const pruneCancelledMemberRoomInbox = (roomOrId, botId, agent) => {
    const roomId = typeof roomOrId === 'string' ? roomOrId : roomOrId?.id
    if (typeof roomId !== 'string' || roomId === '' || typeof agent?.inbox?.remove !== 'function') return 0
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return 0
    const { cancelledAll, cancelledBots } = dispatchedStateOf(rt.ledger?.records?.(book))
    if (cancelledAll === undefined && cancelledBots === undefined) return 0
    let removed = 0
    for (const lane of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
      for (const message of Array.from(lane ?? [])) {
        const src = message?.source
        if (src?.kind !== SOURCE_KIND || src.role !== 'room' || src.roomId !== roomId) continue
        const seqs = Array.isArray(src.ledgerDispatchSeqs) ? src.ledgerDispatchSeqs.filter(Number.isInteger) : []
        if (seqs.length === 0) continue
        const allCancelled = seqs.every(seq => (
          cancelledAll?.has(seq) === true
          || (typeof botId === 'string' && botId !== '' && cancelledBots?.get(seq)?.has(botId) === true)
        ))
        if (!allCancelled) continue
        if (agent.inbox.remove(message.id) === true) removed += 1
      }
    }
    return removed
  }

  const bumpSessionClaimedGen = (roomId) => {
    if (typeof roomId !== 'string' || roomId === '') return
    sessionClaimedGen.set(roomId, (sessionClaimedGen.get(roomId) ?? 0) + 1)
  }

  const noteSessionClaimedSeq = (roomId, seq) => {
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return
    let set = sessionClaimedSeqs.get(roomId)
    if (set === undefined) {
      set = new Set()
      sessionClaimedSeqs.set(roomId, set)
    }
    if (!set.has(seq)) {
      set.add(seq)
      bumpSessionClaimedGen(roomId)
    }
  }

  const clearSessionClaimedSeq = (roomId, seq) => {
    const set = sessionClaimedSeqs.get(roomId)
    if (set === undefined || !set.has(seq)) return
    set.delete(seq)
    if (set.size === 0) sessionClaimedSeqs.delete(roomId)
    bumpSessionClaimedGen(roomId)
  }

  const isSeqSuperseded = (roomId, seq, supersededSet) => (
    Number.isInteger(seq)
    && (supersededSet?.has(seq) === true || sessionClaimedSeqs.get(roomId)?.has(seq) === true)
  )

  const matchesHandoverIdentity = (entry, { inboxId, rpcId } = {}) => {
    if (entry === undefined) return false
    if (typeof inboxId === 'string' && inboxId !== '' && entry.inboxId === inboxId) return true
    if (typeof rpcId === 'string' && rpcId !== '' && entry.rpcId === rpcId) return true
    return false
  }

  const trackInFlightRoomDrain = (roomId, entry) => {
    let set = inFlightRoomDrains.get(roomId)
    if (set === undefined) {
      set = new Set()
      inFlightRoomDrains.set(roomId, set)
    }
    set.add(entry)
  }

  const untrackInFlightRoomDrain = (roomId, entry) => {
    const set = inFlightRoomDrains.get(roomId)
    if (set === undefined) return
    set.delete(entry)
    if (set.size === 0) inFlightRoomDrains.delete(roomId)
  }

  const findInFlightRoomDrain = (roomId, identity) => {
    const set = inFlightRoomDrains.get(roomId)
    if (set === undefined) return undefined
    for (const entry of set) {
      if (matchesHandoverIdentity(entry, identity)) return entry
    }
    return undefined
  }

  const hasInFlightRoomDrainSeq = (roomId, seq) => {
    if (!Number.isInteger(seq)) return false
    const set = inFlightRoomDrains.get(roomId)
    if (set === undefined) return false
    for (const entry of set) {
      if (entry.seq === seq) return true
    }
    return false
  }

  const trackPendingSessionHandover = (roomId, entry) => {
    if (typeof roomId !== 'string' || roomId === '' || entry === undefined) return
    let set = pendingSessionHandovers.get(roomId)
    if (set === undefined) {
      set = new Set()
      pendingSessionHandovers.set(roomId, set)
    }
    set.add(entry)
  }

  const removePendingSessionHandover = (roomId, identity) => {
    const set = pendingSessionHandovers.get(roomId)
    if (set === undefined) return undefined
    for (const entry of set) {
      if (matchesHandoverIdentity(entry, identity)) {
        set.delete(entry)
        if (set.size === 0) pendingSessionHandovers.delete(roomId)
        return entry
      }
    }
    return undefined
  }

  const trackRecoveredDispatches = (roomId, seqs) => {
    if (typeof roomId !== 'string' || roomId === '' || !Array.isArray(seqs) || seqs.length === 0) return
    let set = inFlightRecoveredDispatches.get(roomId)
    if (set === undefined) {
      set = new Set()
      inFlightRecoveredDispatches.set(roomId, set)
    }
    for (const seq of seqs) {
      if (Number.isInteger(seq)) set.add(seq)
    }
  }

  const untrackRecoveredDispatches = (roomId, seqs) => {
    const set = inFlightRecoveredDispatches.get(roomId)
    if (set === undefined) return
    for (const seq of seqs ?? []) set.delete(seq)
    if (set.size === 0) inFlightRecoveredDispatches.delete(roomId)
  }

  const wakeSessionTurnWaiters = (sessionId) => {
    const waiters = sessionTurnWaiters.get(sessionId)
    if (waiters === undefined) return
    for (const wake of [...waiters]) wake()
  }

  const waitSessionHandover = (sessionId, agent, drainEntry, identity, signal) => {
    const settled = () => (
      drainEntry.userMessageLanded === true
      || sessionHasRoomUserMessage(agent, identity)
      || drainEntry.sessionAborted === true
      || drainEntry.state === 'writing'
      || agent?.status !== 'running'
      || signal?.aborted === true
    )
    if (settled()) return Promise.resolve()
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        if (!settled()) return
        done = true
        signal?.removeEventListener('abort', finish)
        const waiters = sessionTurnWaiters.get(sessionId)
        if (waiters !== undefined) {
          waiters.delete(finish)
          if (waiters.size === 0) sessionTurnWaiters.delete(sessionId)
        }
        resolve()
      }
      let waiters = sessionTurnWaiters.get(sessionId)
      if (waiters === undefined) {
        waiters = new Set()
        sessionTurnWaiters.set(sessionId, waiters)
      }
      waiters.add(finish)
      signal?.addEventListener('abort', finish, { once: true })
      finish()
    })
  }

  const sessionHasRoomUserMessage = (agent, { inboxId, rpcId } = {}) => {
    if ((typeof inboxId !== 'string' || inboxId === '') && (typeof rpcId !== 'string' || rpcId === '')) return false
    const events = typeof agent?.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : undefined
    if (!Array.isArray(events)) return false
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'user') continue
      if (typeof inboxId === 'string' && inboxId !== '' && ev.data?.id === inboxId) return true
      if (typeof rpcId === 'string' && rpcId !== '' && typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() === rpcId) return true
    }
    return false
  }

  const liveSessionOf = (sessionId) => (
    typeof sessionId === 'string' && sessionId !== ''
      ? (ctx.get?.('agents')?.get?.(sessionId)?.session ?? ctx.get?.('sessions')?.get?.(sessionId))
      : undefined
  )

  const eventsHaveRoomNativeUserMessage = (events, { inboxId, rpcId } = {}) => {
    if (!Array.isArray(events) || events.length === 0) return false
    const normInbox = typeof inboxId === 'string' && inboxId.trim() !== '' ? inboxId.trim() : undefined
    const normRpc = typeof rpcId === 'string' && rpcId.trim() !== '' ? rpcId.trim() : undefined
    if (normInbox === undefined && normRpc === undefined) return false
    for (const ev of events) {
      if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'user') continue
      if (normInbox !== undefined && typeof ev.data?.id === 'string' && ev.data.id.trim() === normInbox) return true
      if (normRpc !== undefined && typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() === normRpc) return true
    }
    return false
  }

  const confirmRoomNativeUserMessagePersisted = async (room, record, { persistedEvents, session } = {}) => {
    const identity = { inboxId: record?.messageId, rpcId: record?.rpcId }
    if (Array.isArray(persistedEvents)) {
      return eventsHaveRoomNativeUserMessage(persistedEvents, identity)
    }
    const roomSid = session?.id ?? rt.sessionOfRoom(room)
    const liveSession = session ?? liveSessionOf(roomSid)
    if (typeof ctx.sessions?.flush === 'function' && liveSession !== undefined) {
      try {
        const flushed = await ctx.sessions.flush(liveSession)
        if (flushed === false) return false
      } catch {
        return false
      }
    }
    const persistence = ctx.get?.('sessionPersistence')
    if (typeof persistence?.open === 'function' && typeof roomSid === 'string' && roomSid !== '') {
      let handle
      try {
        handle = await persistence.open(roomSid, 'read', { signal: AbortSignal.timeout(2_000) })
        const read = await handle.read(0, undefined, { signal: AbortSignal.timeout(2_000) })
        const diskEvents = Array.isArray(read?.events) ? read.events : []
        return eventsHaveRoomNativeUserMessage(diskEvents, identity)
      } catch {
        return false
      } finally {
        try { await handle?.close?.() } catch {}
      }
    }
    if (typeof rt.readSessionEvidence === 'function' && typeof roomSid === 'string' && roomSid !== '') {
      try {
        const evidence = await rt.readSessionEvidence(roomSid, AbortSignal.timeout(2_000), { preferPersisted: true })
        return evidence?.status === 'ok'
          && evidence.persisted === true
          && eventsHaveRoomNativeUserMessage(evidence.events, identity)
      } catch {
        return false
      }
    }
    return false
  }

  const supersedeRoomLedgerLine = async (room, record, reason = 'session-claimed', options = {}) => {
    if (room === undefined || record === undefined || !Number.isInteger(record.seq)) return false
    noteSessionClaimedSeq(room.id, record.seq)
    const book = bookOf(room.id)
    const alreadySuperseded = supersededSeqsOf(rt.ledger?.records?.(book))?.has(record.seq) === true
    if (alreadySuperseded) {
      clearUnpersistedRoomSupersede(room.id, record.seq)
      try { await rt.ledger.written?.(book) } catch {}
      return true
    }
    const nativePersisted = await confirmRoomNativeUserMessagePersisted(room, record, options)
    if (gs.disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) {
      clearUnpersistedRoomSupersede(room.id, record.seq)
      return false
    }
    if (!nativePersisted) {
      noteUnpersistedRoomSupersede(room.id, record.seq)
      schedulePendingRoomLedgerRetry(room.id)
      return false
    }
    const stillUnsuperseded = supersededSeqsOf(rt.ledger?.records?.(book))?.has(record.seq) !== true
    if (stillUnsuperseded) {
      rt.ledger.append(book, {
        event: 'supersede',
        targetSeq: record.seq,
        ...(typeof record.rpcId === 'string' && record.rpcId !== '' ? { rpcId: record.rpcId } : {}),
        ...(typeof record.messageId === 'string' && record.messageId !== '' ? { messageId: record.messageId } : {}),
        reason,
        time: Date.now(),
      })
    }
    try {
      await rt.ledger.written?.(book)
      clearUnpersistedRoomSupersede(room.id, record.seq)
      if (
        !gs.disposed
        && !rt.deletingRooms?.has(room.id)
        && rt.readOnly?.() === undefined
        && ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))?.status !== 'running'
      ) {
        deps.handoffOrphanedRoomInboxLedgerPosts(room, { ownerSessionId: rt.sessionOfRoom(room), agent: ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room)) })
        if (deps.pendingRoomLedgerDispatches(room).length > 0) {
          schedulePendingRoomLedgerRetry(room.id)
        }
      }
      return true
    } catch (error) {
      noteUnpersistedRoomSupersede(room.id, record.seq)
      schedulePendingRoomLedgerRetry(room.id)
      rt.warn?.('ds-bot: could not persist room ledger supersede for %s#%d: %s', room.id, record.seq, error?.message ?? error)
      return false
    }
  }

  const markRoomLedgerDispatched = (room, seq, { botId, all = false, skipped, cancelled = false, rpcId, messageId, deferRoomLogPrune = false, knownDispatchedAll } = {}) => {
    if (room === undefined || !Number.isInteger(seq)) return
    const book = bookOf(room.id)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return
    let records
    let legacySkippedAll
    if (all && knownDispatchedAll !== undefined) {
      if (knownDispatchedAll.has(seq)) return
    } else {
      records = rt.ledger?.records?.(book)
      const state = dispatchedStateOf(records)
      if (state.dispatchedAll?.has(seq) === true) return
      if (!all && typeof botId === 'string' && botId !== '' && state.dispatchedBots?.get(seq)?.has(botId) === true) return
      legacySkippedAll = state.legacySkippedAll
    }
    const isNativeProof = typeof botId === 'string' && botId !== '' && !cancelled && !(typeof skipped === 'string' && skipped !== '')
    let cancelRpcId
    let cancelMessageId
    if (cancelled) {
      const target = rt.ledger?.record?.(book, seq)
      const rawRpc = typeof rpcId === 'string' && rpcId.trim() !== '' ? rpcId.trim()
        : (typeof target?.rpcId === 'string' && target.rpcId.trim() !== '' ? target.rpcId.trim() : undefined)
      const rawMsg = typeof messageId === 'string' && messageId.trim() !== '' ? messageId.trim()
        : (typeof target?.messageId === 'string' && target.messageId.trim() !== '' ? target.messageId.trim() : undefined)
      cancelRpcId = rawRpc
      cancelMessageId = rawMsg
    }
    rt.ledger.append(book, {
      event: 'dispatched',
      targetSeq: seq,
      ...(typeof botId === 'string' && botId !== '' ? { botId } : {}),
      ...(isNativeProof ? { proof: 'native' } : {}),
      ...(all ? { all: true } : {}),
      ...(typeof skipped === 'string' && skipped !== '' ? { skipped } : {}),
      ...(cancelled ? { cancelled: true } : {}),
      ...(cancelRpcId !== undefined ? { rpcId: cancelRpcId } : {}),
      ...(cancelMessageId !== undefined ? { messageId: cancelMessageId } : {}),
      time: Date.now(),
    })
    if (all && knownDispatchedAll !== undefined) knownDispatchedAll.add(seq)
    if (
      !deferRoomLogPrune
      && all
      && skipped === 'legacy-round-completed'
      && Array.isArray(room.log)
      && room.log.some(line => line?.seq === seq)
    ) {
      records ??= rt.ledger?.records?.(book)
      if (legacySkippedAll === undefined) legacySkippedAll = dispatchedStateOf(records).legacySkippedAll
      const nextSkipped = new Set(legacySkippedAll ?? [])
      nextSkipped.add(seq)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      if (pruneLegacyDuplicatesFromRoomLog(room, nextSkipped, legacyUserEvents, seq)) {
        saveSoon()
      }
    }
  }

  const markSlotLedgerDispatched = (room, slot, extra = {}) => {
    if (room === undefined || slot?.ledgerDispatchSeqs === undefined || slot.ledgerDispatchSeqs.size === 0) return
    for (const seq of slot.ledgerDispatchSeqs) {
      markRoomLedgerDispatched(room, seq, { botId: slot.id, ...extra })
    }
  }

  const roomLedgerDispatchKey = (roomId, seq, botId) => `room-ledger:${roomId}:${seq}:${botId}`

  const roomLedgerBatchDispatchKey = (roomId, seqs, botId) => (
    seqs.length === 1
      ? roomLedgerDispatchKey(roomId, seqs[0], botId)
      : `room-ledger:${roomId}:${seqs.join(',')}:${botId}`
  )

  const roomLedgerIdentityKeysForSeq = (roomId, seq) => {
    if (typeof roomId !== 'string' || roomId === '' || !Number.isInteger(seq)) return []
    const record = rt.ledger?.record?.(bookOf(roomId), seq)
    if (record === undefined || record === null) return []
    return roomIdentityKeysOf({ inboxId: record.messageId, rpcId: record.rpcId })
  }

  const matchesRoomLedgerDispatchSource = (source, roomId, seq, botId, identityKeys) => {
    if (!source || typeof source !== 'object') return false
    if (source.kind !== SOURCE_KIND || source.role !== 'room') return false
    const key = roomLedgerDispatchKey(roomId, seq, botId)
    if (source.idempotencyKey === key || source.exchangeId === key) return true
    if (source.roomId === roomId && Array.isArray(source.ledgerDispatchSeqs) && source.ledgerDispatchSeqs.includes(seq)) {
      return true
    }
    if (source.roomId === roomId && Array.isArray(source.roomMessageIdentities) && source.roomMessageIdentities.length > 0) {
      const keys = identityKeys ?? roomLedgerIdentityKeysForSeq(roomId, seq)
      if (keys.some(k => source.roomMessageIdentities.includes(k))) return true
    }
    return false
  }

  const memberSessionIdsForRoom = (room, botId) => {
    const ids = []
    const seen = new Set()
    const add = (sid) => {
      if (typeof sid !== 'string' || sid === '' || seen.has(sid)) return
      seen.add(sid)
      ids.push(sid)
    }
    add(room?.sessions?.[botId])
    const segments = room?.segments?.[botId]
    if (Array.isArray(segments)) {
      for (let i = segments.length - 1; i >= 0; i -= 1) {
        add(segments[i]?.sessionId)
      }
    }
    return ids
  }

  const findParkedRoomLedgerDelivery = (agent, roomId, seq, botId) => {
    const nextStep = agent?.inbox?.nextStep?.find(message => matchesRoomLedgerDispatchSource(message?.source, roomId, seq, botId))
    if (nextStep !== undefined) return { parked: nextStep, target: 'next-step' }
    const nextTurn = agent?.inbox?.nextTurn?.find(message => matchesRoomLedgerDispatchSource(message?.source, roomId, seq, botId))
    if (nextTurn !== undefined) return { parked: nextTurn, target: 'next-turn' }
    return undefined
  }

  const inspectRoomLedgerReceiptInEvents = (events, roomId, seq, botId, { liveStatus, liveInbox } = {}) => {
    const allEvents = Array.isArray(events) ? events : []
    const queues = { 'next-step': [], 'next-turn': [], note: [] }
    let currentTurn
    let claimedTurn
    for (const event of allEvents) {
      if (!event || typeof event !== 'object') continue
      if (event.type === 'session/end-seed' && event.data?.inherited === true) {
        queues.note.length = 0
        continue
      }
      if (event.type === 'agent/inbox/spliced' || event.type === 'agent/inbox/note-spliced') {
        const targetName = event.type === 'agent/inbox/note-spliced' ? 'note' : event.data?.target
        const queue = queues[targetName]
        const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : []
        let removed = []
        if (queue !== undefined) {
          const start = Number.isInteger(event.data?.start) && event.data.start >= 0 ? event.data.start : 0
          const removedCount = Number.isInteger(event.data?.removedCount) && event.data.removedCount >= 0 ? event.data.removedCount : 0
          removed = queue.splice(start, removedCount, ...inserted)
        }
        for (const msg of removed) {
          if (matchesRoomLedgerDispatchSource(msg?.source, roomId, seq, botId)) {
            if (event.data?.outcome === 'canceled' || event.data?.outcome === 'cancelled') {
              claimedTurn = undefined
            } else if (currentTurn !== undefined) {
              claimedTurn = currentTurn
            }
          }
        }
        continue
      }
      if (event.type === 'turn/start') {
        currentTurn = event.data?.turn
        continue
      }
      if (event.type === 'user/message') {
        if (matchesRoomLedgerDispatchSource(event.data?.source, roomId, seq, botId)) {
          return { status: 'consumed' }
        }
        continue
      }
      if (event.type === 'turn/end') {
        if (claimedTurn !== undefined && currentTurn === claimedTurn) claimedTurn = undefined
        currentTurn = undefined
      }
    }
    if (claimedTurn !== undefined && currentTurn === claimedTurn && liveStatus === 'running') {
      return { status: 'claimed' }
    }
    if (liveInbox !== undefined) {
      const liveParked = findParkedRoomLedgerDelivery({ inbox: liveInbox }, roomId, seq, botId)
      if (liveParked !== undefined) return { status: 'queued', ...liveParked }
      return { status: 'not_found' }
    }
    if (queues['next-step'].some(msg => matchesRoomLedgerDispatchSource(msg?.source, roomId, seq, botId))
      || queues['next-turn'].some(msg => matchesRoomLedgerDispatchSource(msg?.source, roomId, seq, botId))) {
      return { status: 'queued' }
    }
    return { status: 'not_found' }
  }

  const confirmLiveMemberReceiptsPersisted = async (room, botId, seqs, sessionId, liveAgent) => {
    const seqList = Array.isArray(seqs)
      ? [...new Set(seqs.filter(Number.isInteger))]
      : (Number.isInteger(seqs) ? [seqs] : [])
    if (seqList.length === 0) return { persistedSeqs: [], unpersistedSeqs: [] }
    const session = liveAgent?.session ?? liveSessionOf(sessionId)
    if (typeof ctx.sessions?.flush === 'function' && session !== undefined) {
      let flushed
      try {
        flushed = await boundedDispatchStage(
          () => ctx.sessions.flush(session),
          'session flush',
          sessionId,
          positiveTimeoutMs(rt.dispatchFlushTimeoutMs, DISPATCH_FLUSH_TIMEOUT_MS),
        )
      } catch (error) {
        return { persistedSeqs: [], unpersistedSeqs: seqList, error }
      }
      if (flushed === false) {
        return { persistedSeqs: [], unpersistedSeqs: seqList, error: new Error(`session flush returned false for ${sessionId}`) }
      }
    }
    const persistence = ctx.get?.('sessionPersistence')
    if (typeof persistence?.open === 'function' && typeof sessionId === 'string' && sessionId !== '') {
      let handle
      try {
        handle = await persistence.open(sessionId, 'read', { signal: AbortSignal.timeout(2_000) })
        const read = await handle.read(0, undefined, { signal: AbortSignal.timeout(2_000) })
        const diskEvents = Array.isArray(read?.events) ? read.events : []
        const persistedSeqs = []
        const unpersistedSeqs = []
        for (const seq of seqList) {
          const diskState = inspectRoomLedgerReceiptInEvents(diskEvents, room.id, seq, botId)
          if (diskState.status === 'consumed') persistedSeqs.push(seq)
          else unpersistedSeqs.push(seq)
        }
        return { persistedSeqs, unpersistedSeqs }
      } catch (error) {
        return { persistedSeqs: [], unpersistedSeqs: seqList, error }
      } finally {
        try { await handle?.close?.() } catch {}
      }
    }
    const hasPersistenceBackend = typeof ctx.get?.('sessionQuery')?.observeSession === 'function'
    if (typeof rt.readSessionEvidence === 'function' && typeof sessionId === 'string' && sessionId !== '') {
      try {
        const evidence = await rt.readSessionEvidence(sessionId, AbortSignal.timeout(2_000), { preferPersisted: true })
        if (evidence?.status === 'ok' && evidence.persisted === true && Array.isArray(evidence.events)) {
          const persistedSeqs = []
          const unpersistedSeqs = []
          for (const seq of seqList) {
            const diskState = inspectRoomLedgerReceiptInEvents(evidence.events, room.id, seq, botId)
            if (diskState.status === 'consumed') persistedSeqs.push(seq)
            else unpersistedSeqs.push(seq)
          }
          return { persistedSeqs, unpersistedSeqs }
        }
        if (
          !hasPersistenceBackend
          && (evidence?.status === 'unavailable'
            || (evidence?.status === 'not_found' && evidence?.persisted === false && evidence?.source === 'unknown'))
        ) {
          return { persistedSeqs: seqList, unpersistedSeqs: [] }
        }
        return { persistedSeqs: [], unpersistedSeqs: seqList, ...(evidence?.error !== undefined ? { error: evidence.error } : {}) }
      } catch (error) {
        return { persistedSeqs: [], unpersistedSeqs: seqList, error }
      }
    }
    return { persistedSeqs: seqList, unpersistedSeqs: [] }
  }

  const readMemberSessionReceiptState = async (sessionId, cache) => {
    if (typeof sessionId !== 'string' || sessionId === '') return { status: 'not_found', sessionId }
    if (cache?.has(sessionId)) return cache.get(sessionId)
    const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
    const liveSession = liveAgent?.session ?? ctx.get?.('sessions')?.get?.(sessionId)
    let entry
    if (liveSession && typeof liveSession.snapshotEvents === 'function') {
      entry = {
        status: 'ok',
        sessionId,
        liveAgent,
        persisted: false,
        events: liveSession.snapshotEvents(),
        liveStatus: liveAgent?.status ?? 'idle',
        liveInbox: liveAgent?.inbox,
      }
    } else if (typeof rt.readSessionEvidence === 'function') {
      try {
        const evidence = await rt.readSessionEvidence(sessionId, AbortSignal.timeout(2_000), { preferPersisted: true })
        if (evidence?.status === 'ok' && Array.isArray(evidence.events)) {
          entry = {
            status: 'ok',
            sessionId,
            liveAgent: undefined,
            persisted: evidence.persisted === true,
            events: evidence.events,
            liveStatus: 'idle',
            liveInbox: undefined,
          }
        } else if (evidence?.status === 'not_found') {
          entry = { status: 'not_found', sessionId }
        } else if (evidence?.status === 'unavailable') {
          entry = { status: 'unavailable', sessionId }
        } else {
          entry = { status: 'error', sessionId, error: evidence?.error }
        }
      } catch (error) {
        entry = { status: 'error', sessionId, error }
      }
    } else {
      entry = { status: 'unavailable', sessionId }
    }
    cache?.set(sessionId, entry)
    return entry
  }

  const checkMemberRoomLedgerReceipt = async (room, botId, seq, cache) => {
    const sids = memberSessionIdsForRoom(room, botId)
    let hasUnknown = false
    let unknownError
    for (const sid of sids) {
      const state = await readMemberSessionReceiptState(sid, cache)
      if (state.status === 'ok') {
        const status = inspectRoomLedgerReceiptInEvents(state.events, room.id, seq, botId, {
          liveStatus: state.liveStatus,
          liveInbox: state.liveInbox,
        })
        if (status.status === 'consumed') {
          if (state.persisted === true) {
            return { ...status, sessionId: sid, liveAgent: state.liveAgent, persisted: true }
          }
          const check = await confirmLiveMemberReceiptsPersisted(
            room,
            botId,
            [seq],
            sid,
            state.liveAgent ?? ctx.get?.('agents')?.get?.(sid),
          )
          if (check.persistedSeqs.includes(seq)) {
            return { ...status, sessionId: sid, liveAgent: state.liveAgent, persisted: true }
          }
          return {
            status: 'claimed',
            sessionId: sid,
            liveAgent: state.liveAgent,
            unpersisted: true,
            ...(check.error !== undefined ? { error: check.error } : {}),
          }
        }
        if (status.status !== 'not_found') return { ...status, sessionId: sid, liveAgent: state.liveAgent }
        continue
      }
      if (state.status === 'not_found') continue
      let fallbackConfirmedNotFound = false
      if (typeof rt.queryDeliveryStatus === 'function') {
        try {
          const res = await rt.queryDeliveryStatus(sid, { idempotencyKey: roomLedgerDispatchKey(room.id, seq, botId) })
          if (res?.consumed === true || ['completed', 'failed', 'running', 'yielded'].includes(res?.status)) {
            const liveFallbackAgent = ctx.get?.('agents')?.get?.(sid)
            const check = await confirmLiveMemberReceiptsPersisted(room, botId, [seq], sid, liveFallbackAgent)
            if (!check.persistedSeqs.includes(seq)) {
              return { status: 'claimed', sessionId: sid, liveAgent: liveFallbackAgent, unpersisted: true, ...(check.error !== undefined ? { error: check.error } : {}) }
            }
            return { status: 'consumed', sessionId: sid, persisted: true }
          }
          if (res?.status === 'queued') return { status: 'queued', sessionId: sid }
          if (res?.status === 'claimed') return { status: 'claimed', sessionId: sid }
          if (res?.status === 'not_found' && res?.truncated !== true && state.status === 'unavailable') {
            fallbackConfirmedNotFound = true
          }
        } catch (error) {
          unknownError ??= error
        }
      } else if (state.status === 'unavailable') {
        continue
      }
      if (!fallbackConfirmedNotFound) {
        hasUnknown = true
        unknownError ??= state.error
      }
    }
    if (hasUnknown) {
      return { status: 'unknown', ...(unknownError !== undefined ? { error: unknownError } : {}) }
    }
    return { status: 'not_found' }
  }

  const resolveQueuedMemberLedgerDelivery = async (room, member, seqs, {
    agent: initialAgent,
    sessionId,
    parkedId,
    key,
    signal,
    round,
    slot,
  } = {}) => {
    const seqList = Array.isArray(seqs)
      ? [...new Set(seqs.filter(Number.isInteger))].sort((a, b) => a - b)
      : (Number.isInteger(seqs) ? [seqs] : [])
    if (seqList.length === 0) return { status: 'not_found', consumedSeqs: [] }

    const isAborted = () => (
      gs.disposed
      || rt.deletingRooms?.has(room.id)
      || signal?.aborted === true
      || round?.abort?.signal?.aborted === true
      || slot?.status === 'cancelled'
      || slot?.status === 'left'
    )
    const isAnySeqCancelled = () => seqList.some(seq => isRoomLedgerSeqCancelled(room, seq, member.id))
    const isAbortedOrCancelled = () => isAborted() || isAnySeqCancelled()

    const findMatchingParked = (agent) => {
      if (parkedId !== undefined) {
        const nextStep = agent?.inbox?.nextStep?.find(message => message?.id === parkedId)
        if (nextStep !== undefined) return { parked: nextStep, target: 'next-step' }
        const nextTurn = agent?.inbox?.nextTurn?.find(message => message?.id === parkedId)
        if (nextTurn !== undefined) return { parked: nextTurn, target: 'next-turn' }
        return undefined
      }
      if (typeof key === 'string' && key !== '') {
        const byKey = deps.findParkedRoomDelivery(agent, key)
        if (byKey !== undefined) return byKey
      }
      for (const seq of seqList) {
        const bySeq = findParkedRoomLedgerDelivery(agent, room.id, seq, member.id)
        if (bySeq !== undefined) return bySeq
      }
      return undefined
    }

    const inspectLive = (agent) => {
      const liveEvents = typeof agent?.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
      if (typeof key === 'string' && key !== ''
        && liveEvents.some(ev => ev?.type === 'user/message' && deps.matchesKey(ev.data?.source, key))) {
        return { status: 'consumed', consumedSeqs: [...seqList] }
      }
      const consumedSeqs = []
      let hasClaimed = false
      let hasQueued = false
      for (const seq of seqList) {
        const state = inspectRoomLedgerReceiptInEvents(liveEvents, room.id, seq, member.id, {
          liveStatus: agent.status,
          liveInbox: agent.inbox,
        })
        if (state.status === 'consumed') consumedSeqs.push(seq)
        else if (state.status === 'claimed') hasClaimed = true
        else if (state.status === 'queued') hasQueued = true
      }
      if (consumedSeqs.length === seqList.length) return { status: 'consumed', consumedSeqs }
      if (hasClaimed) return { status: 'claimed', consumedSeqs }
      if (hasQueued) return { status: 'queued', consumedSeqs }
      return { status: 'not_found', consumedSeqs }
    }

    const pruneCancelledParked = async (agent) => {
      if (agent === undefined || !isAnySeqCancelled()) return
      const parked = findMatchingParked(agent)
      if (
        parked !== undefined
        && seqList.every(seq => !isRoomLedgerSeqCancelled(room, seq, member.id) || isParkedMessageFullyCancelled(room, member.id, parked.parked, seq))
        && seqList.some(seq => isRoomLedgerSeqCancelled(room, seq, member.id) && isParkedMessageFullyCancelled(room, member.id, parked.parked, seq))
        && agent.inbox?.remove?.(parked.parked.id) === true
      ) {
        if (typeof ctx.sessions?.flush === 'function') {
          const flushSid = sessionId ?? agent.id ?? agent.session?.id ?? 'unknown'
          try {
            await boundedDispatchStage(
              () => ctx.sessions.flush(agent.session),
              'session flush',
              flushSid,
              positiveTimeoutMs(rt.dispatchFlushTimeoutMs, DISPATCH_FLUSH_TIMEOUT_MS),
            )
          } catch {}
        }
      }
    }

    if (isAbortedOrCancelled()) {
      await pruneCancelledParked(initialAgent ?? (typeof sessionId === 'string' ? ctx.get?.('agents')?.get?.(sessionId) : undefined))
      return { status: 'cancelled', consumedSeqs: [] }
    }

    const run = async () => {
      const live = typeof sessionId === 'string' && sessionId !== '' ? ctx.get?.('agents')?.get?.(sessionId) : undefined
      let agent = live ?? (initialAgent?.status !== 'disposed' ? initialAgent : undefined)
      if (agent === undefined && typeof sessionId === 'string' && sessionId !== '' && typeof rt.resolveAgent === 'function') {
        try {
          await rt.ensureCapabilities?.(sessionId)
          agent = await rt.resolveAgent(sessionId)
        } catch (error) {
          rt.warn?.('ds-bot: resolving member session %s for parked room ledger delivery failed: %s', sessionId, error?.message ?? error)
          return { status: 'unknown', consumedSeqs: [] }
        }
      }
      if (agent === undefined) return { status: 'unknown', consumedSeqs: [] }

      const verifyConsumed = (candidateSeqs) => (
        confirmLiveMemberReceiptsPersisted(room, member.id, candidateSeqs, sessionId, agent)
      )

      // Synchronous pre-wake verification (zero awaits before remove/enqueue):
      if (isAbortedOrCancelled()) {
        await pruneCancelledParked(agent)
        return { status: 'cancelled', consumedSeqs: [] }
      }
      const recheck = inspectLive(agent)
      if (recheck.status === 'consumed') {
        const { persistedSeqs, unpersistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: unpersistedSeqs.length > 0 ? 'claimed' : 'consumed', consumedSeqs: persistedSeqs }
      }
      if (recheck.status === 'claimed') {
        const { persistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: 'claimed', consumedSeqs: persistedSeqs }
      }
      if (seqList.every(seq => isRoomLedgerSeqClosed(room, seq, member.id))) {
        await pruneCancelledParked(agent)
        const { persistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: 'cancelled', consumedSeqs: persistedSeqs }
      }
      const parked = findMatchingParked(agent)
      if (parked === undefined) {
        const { persistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: 'not_found', consumedSeqs: persistedSeqs }
      }
      const hasLiveMemberWaiter = () => {
        for (const waiter of rt.roomWaiters?.values?.() ?? []) {
          if (waiter.roomId !== room.id || waiter.botId !== member.id) continue
          if (sessionId !== undefined && waiter.sessionId !== undefined && waiter.sessionId !== sessionId) continue
          if (slot !== undefined && waiter.slot === slot) continue
          return true
        }
        return false
      }
      if (agent.status === 'running' || hasLiveMemberWaiter()) {
        const { persistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: 'claimed', consumedSeqs: persistedSeqs }
      }
      const resolvedKey = parked.parked?.source?.idempotencyKey
        ?? (typeof key === 'string' && key !== '' ? key : roomLedgerBatchDispatchKey(room.id, seqList, member.id))
      let woken = false
      try {
        woken = await deps.wakeParkedRoomDelivery(agent, resolvedKey, parked)
      } catch (error) {
        rt.warn?.('ds-bot: waking parked room ledger delivery for %s in %s failed: %s', member.name, room.name, error?.message ?? error)
        const { persistedSeqs } = await verifyConsumed(recheck.consumedSeqs)
        return { status: 'unknown', consumedSeqs: persistedSeqs }
      }
      if (!woken) {
        const after = inspectLive(agent)
        const { persistedSeqs, unpersistedSeqs } = await verifyConsumed(after.consumedSeqs)
        if (after.status === 'consumed') {
          return { status: unpersistedSeqs.length > 0 ? 'claimed' : 'consumed', consumedSeqs: persistedSeqs }
        }
        if (after.status === 'claimed') return { status: 'claimed', consumedSeqs: persistedSeqs }
        return { status: 'not_found', consumedSeqs: persistedSeqs }
      }
      const { persistedSeqs, unpersistedSeqs } = await verifyConsumed(seqList)
      if (unpersistedSeqs.length > 0) return { status: 'claimed', consumedSeqs: persistedSeqs }
      return { status: 'consumed', consumedSeqs: persistedSeqs }
    }
    return typeof rt.withSessionLease === 'function' && typeof sessionId === 'string' && sessionId !== ''
      ? rt.withSessionLease(sessionId, run)
      : run()
  }

  const resolveQueuedMemberLedgerReceipt = async (room, member, seq, receipt, { signal, round, slot } = {}) => {
    const res = await resolveQueuedMemberLedgerDelivery(room, member, [seq], {
      agent: receipt.liveAgent,
      sessionId: receipt.sessionId,
      signal,
      round,
      slot,
    })
    return res.status
  }

  const reconcileRoomLedgerWithMemberSessions = async (room, pendingItems) => {
    if (room === undefined || !Array.isArray(pendingItems) || pendingItems.length === 0) {
      return { marked: 0, claimedBySeq: new Map(), unknownBySeq: new Map(), cancelledBySeq: new Map() }
    }
    const cache = new Map()
    const claimedBySeq = new Map()
    const unknownBySeq = new Map()
    const cancelledBySeq = new Map()
    const addToMap = (map, seq, botId) => {
      let set = map.get(seq)
      if (set === undefined) { set = new Set(); map.set(seq, set) }
      set.add(botId)
    }
    let marked = 0
    for (const item of pendingItems) {
      const seq = item.record?.seq
      if (!Number.isInteger(seq)) continue
      for (const peer of item.speakers ?? []) {
        if (isRoomLedgerSeqClosed(room, seq, peer.id)) {
          addToMap(cancelledBySeq, seq, peer.id)
          continue
        }
        const receipt = await checkMemberRoomLedgerReceipt(room, peer.id, seq, cache)
        const resolved = receipt.status === 'queued'
          ? await resolveQueuedMemberLedgerReceipt(room, peer, seq, receipt)
          : receipt.status
        if (resolved === 'consumed') {
          if (!isRoomLedgerSeqCancelled(room, seq, peer.id)) {
            markRoomLedgerDispatched(room, seq, { botId: peer.id })
            marked += 1
          }
          continue
        }
        if (resolved === 'claimed') {
          addToMap(claimedBySeq, seq, peer.id)
          continue
        }
        if (resolved === 'unknown') {
          addToMap(unknownBySeq, seq, peer.id)
          rt.warn?.('ds-bot: deferring room ledger dispatch %s#%d for %s because member receipt evidence is unreadable: %s', room.id, seq, peer.name, receipt.error?.message ?? receipt.error ?? 'unknown')
          continue
        }
        if (resolved === 'cancelled') {
          addToMap(cancelledBySeq, seq, peer.id)
        }
      }
    }
    return { marked, claimedBySeq, unknownBySeq, cancelledBySeq }
  }

  const rowsDerivedFor = (roomId, book, ledgerRecords, readOnly) => {
    const persistedGen = rt.ledger?.persistedGen?.(book) ?? 0
    const cached = rowsDerivedCache.get(ledgerRecords)
    if (
      cached !== undefined
      && cached.recordsLen === ledgerRecords.length
      && cached.persistedGen === persistedGen
      && cached.readOnly === readOnly
    ) return cached
    let superseded
    let legacySkippedAll
    const legacyUserEvents = new Map()
    const persisted = readOnly ? null : persistedCheck(book)
    for (const record of ledgerRecords) {
      if (record !== null && typeof record === 'object') {
        if (record.event === 'supersede' && Number.isInteger(record.targetSeq)) {
          (superseded ??= new Set()).add(record.targetSeq)
        }
        if (
          record.event === 'dispatched'
          && Number.isInteger(record.targetSeq)
          && record.all === true
          && record.skipped === 'legacy-round-completed'
        ) {
          (legacySkippedAll ??= new Set()).add(record.targetSeq)
        }
      }
      if (isPersistedLegacyUserEventRow(record, persisted)) {
        let seqs = legacyUserEvents.get(record.eventSession)
        if (seqs === undefined) {
          seqs = new Set()
          legacyUserEvents.set(record.eventSession, seqs)
        }
        seqs.add(record.eventSeq)
      }
    }
    const derived = {
      recordsLen: ledgerRecords.length,
      persistedGen,
      readOnly,
      superseded,
      legacySkippedAll,
      legacyUserEvents,
    }
    rowsDerivedCache.set(ledgerRecords, derived)
    return derived
  }

  const rowsView = (roomId, from, to, anchor) => {
    const room = rt.roomOf(roomId)
    if (room !== undefined) ensureRoomLog(room)
    const book = bookOf(roomId)
    let end = to
    if (end === undefined) {
      const nextFrom = rt.ledger.nextAnchor(book, from, anchor)
      if (nextFrom !== undefined) end = nextFrom - 1
    }
    const ledgerRecords = rt.ledger?.records?.(book) ?? []
    const { superseded, legacySkippedAll, legacyUserEvents } = rowsDerivedFor(
      roomId,
      book,
      ledgerRecords,
      rt.readOnly?.() !== undefined,
    )
    const booked = rt.ledger.range(book, from, end)
      .filter(record => (
        record.session !== true
        && record.event === undefined
        && !isSeqSuperseded(roomId, record.seq, superseded)
        && !isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)
      ))
    const persistedBooked = new WeakSet()
    const persisted = persistedCheck(book)
    for (const record of booked) {
      if (persisted(record)) persistedBooked.add(record)
    }
    const known = new Set(booked.map(record => record.seq).filter(Number.isInteger))
    // A line the book refused stays only in room.log; the window must still see the ones the
    // chat itself shows (the unsaved notice and the kind rows). A refused text line never is
    // one of them, so the tail merge is a named set, not "whatever the book does not have".
    const refused = (room?.log ?? []).filter(line => Number.isInteger(line.seq)
      && (from === undefined || line.seq >= from)
      && (end === undefined || line.seq <= end)
      && !known.has(line.seq)
      && !isSeqSuperseded(roomId, line.seq, superseded)
      // A session row is the group Session's own copy of a line, never a row for the client.
      && line.session !== true
      && (line.kind === 'notice' || KIND_RESIDUE.has(line.kind)))
    const rows = [...booked, ...refused]
      .sort((a, b) => a.seq - b.seq)
      .map(line => rowOf(projectRoomLine(room, line), { persisted: persistedBooked.has(line) }))
      .filter(Boolean)
    return { rows, open: end === undefined }
  }

  const groupRows = (roomId, from, to, anchor) => rowsView(roomId, from, to, anchor).rows

  const isRoomLedgerUserHandoverRecord = (record, inboxId, rpcId) => {
    if (
      record === null
      || typeof record !== 'object'
      || record.kind !== undefined
      || record.botId !== undefined
      || record.session === true
      || record.event !== undefined
    ) return false
    if (rpcId !== '' && typeof record.rpcId === 'string' && record.rpcId.trim() === rpcId) return true
    if (inboxId !== '' && typeof record.messageId === 'string' && record.messageId.trim() === inboxId) return true
    return false
  }

  const handoverIndexFor = (records) => {
    const cached = handoverIndexCache.get(records)
    if (cached !== undefined && cached.recordsLen === records.length) return cached
    const superseded = new Set()
    const candidates = []
    let pos = -1
    for (const record of records) {
      pos += 1
      if (record?.event === 'supersede' && Number.isInteger(record.targetSeq)) superseded.add(record.targetSeq)
      if (record === null || typeof record !== 'object') continue
      if (record.kind !== undefined || record.botId !== undefined || record.session === true || record.event !== undefined) continue
      const rpc = typeof record.rpcId === 'string' ? record.rpcId.trim() : ''
      const message = typeof record.messageId === 'string' ? record.messageId.trim() : ''
      if (rpc === '' && message === '') continue
      candidates.push({ record, pos, rpc, message })
    }
    const byRpcId = new Map()
    const byMessageId = new Map()
    const add = (map, key, entry) => {
      let list = map.get(key)
      if (list === undefined) {
        list = []
        map.set(key, list)
      }
      list.push(entry)
    }
    for (const candidate of candidates) {
      if (Number.isInteger(candidate.record.seq) && superseded.has(candidate.record.seq)) continue
      const entry = { record: candidate.record, pos: candidate.pos }
      if (candidate.rpc !== '') add(byRpcId, candidate.rpc, entry)
      if (candidate.message !== '') add(byMessageId, candidate.message, entry)
    }
    const index = { recordsLen: records.length, byRpcId, byMessageId }
    handoverIndexCache.set(records, index)
    return index
  }

  const findRoomLedgerHandover = (roomId, { inboxId, rpcId } = {}) => {
    if (typeof roomId !== 'string' || roomId === '') {
      return { found: false, persisted: false }
    }
    const trimmedInboxId = typeof inboxId === 'string' ? inboxId.trim() : ''
    const trimmedRpcId = typeof rpcId === 'string' ? rpcId.trim() : ''
    if (trimmedInboxId === '' && trimmedRpcId === '') {
      return { found: false, persisted: false }
    }
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) {
      return { found: false, persisted: false }
    }
    const records = rt.ledger?.records?.(book) ?? []
    if (records.length === 0) return { found: false, persisted: false }
    const index = handoverIndexFor(records)
    const rpcList = trimmedRpcId !== '' ? index.byRpcId.get(trimmedRpcId) : undefined
    const messageList = trimmedInboxId !== '' ? index.byMessageId.get(trimmedInboxId) : undefined
    if (rpcList === undefined && messageList === undefined) return { found: false, persisted: false }
    const persisted = persistedCheck(book)
    let pendingMatch
    let rpcAt = rpcList?.length ?? 0
    let messageAt = messageList?.length ?? 0
    let lastPos = -1
    while (rpcAt > 0 || messageAt > 0) {
      let entry
      if (messageAt === 0 || (rpcAt > 0 && rpcList[rpcAt - 1].pos > messageList[messageAt - 1].pos)) {
        rpcAt -= 1
        entry = rpcList[rpcAt]
      } else {
        messageAt -= 1
        entry = messageList[messageAt]
      }
      if (entry.pos === lastPos) continue
      lastPos = entry.pos
      const record = entry.record
      // Session-claimed seqs change without touching the records array, so read them live.
      if (isSeqSuperseded(roomId, record.seq, undefined)) continue
      if (persisted(record)) return { found: true, persisted: true, record }
      pendingMatch ??= record
    }
    if (pendingMatch !== undefined) return { found: true, persisted: false, record: pendingMatch }
    return { found: false, persisted: false }
  }

  const findRawActiveLedgerUserRecords = (roomId, { inboxId, rpcId } = {}) => {
    if (typeof roomId !== 'string' || roomId === '') return []
    const trimmedInboxId = typeof inboxId === 'string' ? inboxId.trim() : ''
    const trimmedRpcId = typeof rpcId === 'string' ? rpcId.trim() : ''
    if (trimmedInboxId === '' && trimmedRpcId === '') return []
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return []
    const records = rt.ledger?.records?.(book) ?? []
    const superseded = supersededSeqsOf(records)
    const matches = []
    for (const record of records) {
      if (!isRoomLedgerUserHandoverRecord(record, trimmedInboxId, trimmedRpcId)) continue
      if (Number.isInteger(record.seq) && superseded?.has(record.seq) === true) continue
      matches.push(record)
    }
    return matches
  }

  const findMatchingRoomLedgerDispatchRecord = (roomId, { inboxId, rpcId } = {}, checkPersisted = undefined) => {
    if (typeof roomId !== 'string' || roomId === '') return undefined
    const trimmedInboxId = typeof inboxId === 'string' ? inboxId.trim() : ''
    const trimmedRpcId = typeof rpcId === 'string' ? rpcId.trim() : ''
    if (trimmedInboxId === '' && trimmedRpcId === '') return undefined
    const book = bookOf(roomId)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return undefined
    const records = rt.ledger?.records?.(book) ?? []
    const persisted = checkPersisted ?? persistedCheck(book)
    let fallback
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i]
      if (record?.dispatch !== 'pending' || !Number.isInteger(record.seq)) continue
      if (!isRoomLedgerUserHandoverRecord(record, trimmedInboxId, trimmedRpcId)) continue
      if (persisted(record)) return record
      fallback ??= record
    }
    return fallback
  }

  const reconcileRoomLedgerWithSessionEvents = async (roomOrId, events, options = {}) => {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (room === undefined || !Array.isArray(events) || events.length === 0) return 0
    const book = bookOf(room.id)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return 0
    const records = rt.ledger?.records?.(book) ?? []
    if (records.length === 0) return 0
    const superseded = supersededSeqsOf(records)
    // Short-circuit before scanning `events` when no active non-session user rows exist
    // in the ledger (the normal steady state for settled long-history rooms).
    const candidates = []
    for (const record of records) {
      if (
        record !== null
        && typeof record === 'object'
        && record.kind === undefined
        && record.botId === undefined
        && record.session !== true
        && record.event === undefined
        && Number.isInteger(record.seq)
        && superseded?.has(record.seq) !== true
        && ((typeof record.rpcId === 'string' && record.rpcId.trim() !== '')
          || (typeof record.messageId === 'string' && record.messageId.trim() !== ''))
      ) {
        candidates.push(record)
      }
    }
    if (candidates.length === 0) return 0
    const nativeInboxIds = new Set()
    const nativeRpcIds = new Set()
    for (const ev of events) {
      if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'user') continue
      if (typeof ev.data?.id === 'string' && ev.data.id.trim() !== '') nativeInboxIds.add(ev.data.id.trim())
      if (typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId.trim() !== '') {
        nativeRpcIds.add(ev.data.source.rpcId.trim())
      }
    }
    if (nativeInboxIds.size === 0 && nativeRpcIds.size === 0) return 0
    const persisted = persistedCheck(book)
    const activeUserRecords = candidates.filter(record => (
      ((typeof record.rpcId === 'string' && nativeRpcIds.has(record.rpcId.trim()))
        || (typeof record.messageId === 'string' && nativeInboxIds.has(record.messageId.trim())))
      && persisted(record)
    ))
    let fixed = 0
    for (const record of activeUserRecords) {
      if (await supersedeRoomLedgerLine(room, record, 'session-claimed-reconcile', options)) {
        fixed += 1
      }
    }
    return fixed
  }

  const createUnhandledTurnScanState = () => ({
    scannedLen: 0,
    firstEvent: undefined,
    lastEvent: undefined,
    closedUnhandled: [],
    turnUsers: [],
    turnRelayCallIds: new Set(),
    sawToolRequest: false,
    sawRelaySucceeded: false,
    sawAsyncRelayResult: false,
    asyncRelayAnchor: undefined,
    asyncRelayFrom: undefined,
    sawPlainAssistantText: false,
  })

  const advanceUnhandledTurnScanState = (state, events, fromIndex) => {
    const resetTurn = () => {
      state.turnUsers = []
      state.turnRelayCallIds = new Set()
      state.sawToolRequest = false
      state.sawRelaySucceeded = false
      state.sawAsyncRelayResult = false
      state.asyncRelayAnchor = undefined
      state.asyncRelayFrom = undefined
      state.sawPlainAssistantText = false
    }
    const pushTurnUsers = (target, asyncRelayed) => {
      for (const item of state.turnUsers) {
        target.push(Object.freeze({
          ...item,
          ...(asyncRelayed
            ? {
                asyncRelay: true,
                ...(typeof state.asyncRelayAnchor === 'string' && state.asyncRelayAnchor !== '' ? { relayAnchor: state.asyncRelayAnchor } : {}),
                ...(Number.isInteger(state.asyncRelayFrom) ? { relayFrom: state.asyncRelayFrom } : {}),
              }
            : {}),
        }))
      }
    }
    for (let i = fromIndex; i < events.length; i += 1) {
      const ev = events[i]
      if (ev === null || typeof ev !== 'object') continue
      if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
        const rpcId = typeof ev.data?.source?.rpcId === 'string' ? ev.data.source.rpcId.trim() : ''
        const inboxId = typeof ev.data?.id === 'string' ? ev.data.id.trim() : ''
        if (rpcId !== '' && !rpcId.startsWith('api:')) {
          if (state.sawRelaySucceeded) {
            if (state.sawAsyncRelayResult && state.turnUsers.length > 0) pushTurnUsers(state.closedUnhandled, true)
            resetTurn()
          }
          state.turnUsers.push({ ev, rpcId, inboxId })
        }
        continue
      }
      if (ev.type === 'assistant/message') {
        const content = Array.isArray(ev.data?.message?.content)
          ? ev.data.message.content
          : (Array.isArray(ev.data?.content) ? ev.data.content : [])
        let hasToolCall = false
        for (const block of content) {
          if (block === null || typeof block !== 'object') continue
          if (block.type === 'tool-call') {
            hasToolCall = true
            state.sawToolRequest = true
            if ((block.name === 'group_relay' || block.name === 'run_code') && typeof block.id === 'string' && block.id !== '') {
              state.turnRelayCallIds.add(block.id)
            }
          }
        }
        if (!hasToolCall && content.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')) {
          state.sawPlainAssistantText = true
        }
        continue
      }
      if (ev.type === 'tool/call') {
        state.sawToolRequest = true
        const name = ev.data?.name
        if (name === 'group_relay' || (name === 'run_code' && String(ev.data?.arguments ?? '').includes('group_relay'))) {
          if (typeof ev.data?.callId === 'string' && ev.data.callId !== '') state.turnRelayCallIds.add(ev.data.callId)
        }
        continue
      }
      if (ev.type === 'tool/result') {
        const callId = ev.data?.message?.toolCallId ?? ev.data?.callId
        const isError = ev.data?.error !== undefined
          || ev.data?.message?.isError === true
          || (Array.isArray(ev.data?.message?.content) && ev.data.message.content.some(block => block?.isError === true))
        if (!isError && typeof callId === 'string' && state.turnRelayCallIds.has(callId)) {
          state.sawRelaySucceeded = true
          try {
            const parsed = JSON.parse(stripRelayPrefix(textOf(ev.data?.message?.content)))
            if (Number.isInteger(parsed?.from) && typeof parsed?.anchor === 'string' && parsed.anchor !== '') {
              state.sawAsyncRelayResult = true
              state.asyncRelayAnchor = parsed.anchor
              state.asyncRelayFrom = parsed.from
            }
          } catch {}
        }
        continue
      }
      if (ev.type === 'turn/end') {
        const reasonKind = ev.data?.reason?.kind
        const relayDone = state.sawRelaySucceeded && !state.sawAsyncRelayResult
        const plainTextDone = state.sawPlainAssistantText && !state.sawToolRequest && reasonKind !== 'error' && reasonKind !== 'interrupted'
        if (!(relayDone || plainTextDone) && state.turnUsers.length > 0) {
          pushTurnUsers(state.closedUnhandled, state.sawRelaySucceeded && state.sawAsyncRelayResult)
        }
        resetTurn()
      }
    }
    state.scannedLen = events.length
    state.firstEvent = events[0]
    state.lastEvent = events[events.length - 1]
  }

  const collectUnhandledNativeRoomTurnsWithMeta = (events, { includeOpenTurn = false, includeAsyncRelayed = false, session } = {}) => {
    if (!Array.isArray(events) || events.length === 0) return { turns: [], closedCount: 0 }
    const cacheableSession = session !== null && typeof session === 'object' ? session : undefined
    let state
    if (cacheableSession !== undefined) {
      const cached = unhandledTurnScanCache.get(cacheableSession)
      const canResume = cached !== undefined
        && events.length >= cached.scannedLen
        && (cached.scannedLen === 0 || (events[0] === cached.firstEvent && events[cached.scannedLen - 1] === cached.lastEvent))
      state = canResume ? cached : createUnhandledTurnScanState()
      if (!canResume || events.length > state.scannedLen) {
        advanceUnhandledTurnScanState(state, events, state.scannedLen)
      }
      if (!canResume) unhandledTurnScanCache.set(cacheableSession, state)
    } else {
      state = createUnhandledTurnScanState()
      advanceUnhandledTurnScanState(state, events, 0)
    }
    const closed = includeAsyncRelayed
      ? state.closedUnhandled.slice()
      : state.closedUnhandled.filter(item => item.asyncRelay !== true)
    const closedCount = closed.length
    const hasOpenUnhandled = includeOpenTurn
      && (!state.sawRelaySucceeded || (includeAsyncRelayed && state.sawAsyncRelayResult))
      && state.turnUsers.length > 0
    if (!hasOpenUnhandled) {
      return { turns: closed, closedCount }
    }
    const openAsync = state.sawRelaySucceeded && state.sawAsyncRelayResult
    const turns = closed
    for (const item of state.turnUsers) {
      turns.push(Object.freeze({
        ...item,
        ...(openAsync
          ? {
              asyncRelay: true,
              ...(typeof state.asyncRelayAnchor === 'string' && state.asyncRelayAnchor !== '' ? { relayAnchor: state.asyncRelayAnchor } : {}),
              ...(Number.isInteger(state.asyncRelayFrom) ? { relayFrom: state.asyncRelayFrom } : {}),
            }
          : {}),
      }))
    }
    return { turns, closedCount }
  }

  const collectUnhandledNativeRoomTurns = (events, options = {}) => (
    collectUnhandledNativeRoomTurnsWithMeta(events, options).turns
  )

  const collectRoomSessionReferences = (events) => {
    const byKey = new Map()
    if (!Array.isArray(events) || events.length === 0) return byKey
    let currentKeys = []
    for (const ev of events) {
      if (ev === null || typeof ev !== 'object') continue
      if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
        const rpcId = typeof ev.data?.source?.rpcId === 'string' ? ev.data.source.rpcId.trim() : ''
        const inboxId = typeof ev.data?.id === 'string' ? ev.data.id.trim() : ''
        currentKeys = rpcId !== '' && !rpcId.startsWith('api:')
          ? roomIdentityKeysOf({ inboxId: inboxId || undefined, rpcId })
          : []
        continue
      }
      if (ev.type === 'user/message' && ev.data?.source?.kind === REFERENCE_KIND) {
        const refText = textOf(ev.data?.content)
        if (refText !== '' && currentKeys.length > 0) {
          const labels = (Array.isArray(ev.data?.source?.references) ? ev.data.source.references : [])
            .map(ref => ref?.label)
            .filter(label => typeof label === 'string' && label !== '')
          const entry = { labels, text: refText }
          for (const key of currentKeys) {
            let list = byKey.get(key)
            if (list === undefined) { list = []; byKey.set(key, list) }
            list.push(entry)
          }
        }
        continue
      }
      if (ev.type === 'assistant/message' || ev.type === 'tool/call' || ev.type === 'tool/result' || ev.type === 'turn/end') {
        currentKeys = []
      }
    }
    return byKey
  }

  const refsOfIdentity = (refsByIdentity, identity) => {
    if (refsByIdentity === undefined || refsByIdentity.size === 0) return undefined
    for (const key of roomIdentityKeysOf(identity)) {
      const list = refsByIdentity.get(key)
      if (list !== undefined && list.length > 0) return list
    }
    return undefined
  }

  const isLegacyUserRowShape = rec => (
    rec !== null
    && typeof rec === 'object'
    && rec.event === undefined
    && rec.kind === undefined
    && rec.botId === undefined
    && rec.who === 'User'
    && rec.schedule !== true
    && rec.dispatch !== 'pending'
    && !Number.isFinite(rec.originTime)
    && !(typeof rec.rpcId === 'string' && rec.rpcId.trim() !== '')
    && !(typeof rec.messageId === 'string' && rec.messageId.trim() !== '')
  )

  const isPersistedLegacyUserRow = (rec, persisted) => (
    isLegacyUserRowShape(rec)
    && (persisted === null || persisted(rec))
  )

  const isPersistedLegacyUserEventRow = (rec, persisted) => (
    isLegacyUserRowShape(rec)
    && Number.isInteger(rec.eventSeq)
    && typeof rec.eventSession === 'string'
    && rec.eventSession !== ''
    && (persisted === null || persisted(rec))
  )

  const collectLegacyUserEventSeqs = (book, records) => {
    const bySession = new Map()
    if (!Array.isArray(records) || records.length === 0) return bySession
    // One snapshot per synchronous scan: a read-only window reads every record from disk,
    // and a writable host reuses one open(book)/lease check for all legacy rows.
    const persisted = rt.readOnly?.() !== undefined ? null : persistedCheck(book)
    for (const rec of records) {
      if (!isPersistedLegacyUserEventRow(rec, persisted)) continue
      let seqs = bySession.get(rec.eventSession)
      if (seqs === undefined) {
        seqs = new Set()
        bySession.set(rec.eventSession, seqs)
      }
      seqs.add(rec.eventSeq)
    }
    return bySession
  }

  const hasLegacyUserEvent = (legacyBySession, sid, eventSeq) => (
    legacyBySession !== undefined
    && typeof sid === 'string'
    && sid !== ''
    && Number.isInteger(eventSeq)
    && legacyBySession.get(sid)?.has(eventSeq) === true
  )

  const isLegacyColdDuplicateRecord = (record, legacySkippedAll, legacyUserEvents) => (
    record !== null
    && typeof record === 'object'
    && record.event === undefined
    && record.kind === undefined
    && record.botId === undefined
    && record.session !== true
    && (
      (Number.isInteger(record.seq) && legacySkippedAll?.has(record.seq) === true)
      || (Number.isFinite(record.originTime) && hasLegacyUserEvent(legacyUserEvents, record.eventSession, record.eventSeq))
    )
  )

  const pruneLegacyDuplicatesFromRoomLog = (room, legacySkippedAll, legacyUserEvents, extraSkippedSeq) => {
    if (!Array.isArray(room?.log) || room.log.length === 0) return false
    const kept = room.log.filter(line => (
      (extraSkippedSeq === undefined || line?.seq !== extraSkippedSeq)
      && !isLegacyColdDuplicateRecord(line, legacySkippedAll, legacyUserEvents)
    ))
    if (kept.length === room.log.length) return false
    const book = bookOf(room.id)
    const records = typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)
      ? []
      : (rt.ledger?.records?.(book) ?? [])
    const superseded = supersededSeqsOf(records)
    const bySeq = new Map()
    for (const line of kept) {
      if (Number.isInteger(line?.seq)) bySeq.set(line.seq, line)
    }
    if (bySeq.size < ROOM_LOG_MAX && records.length > 0) {
      for (let i = records.length - 1; i >= 0 && bySeq.size < ROOM_LOG_MAX; i -= 1) {
        const rec = records[i]
        if (!Number.isInteger(rec?.seq) || bySeq.has(rec.seq)) continue
        if (superseded?.has(rec.seq) || !memberLine(rec)) continue
        if (extraSkippedSeq !== undefined && rec.seq === extraSkippedSeq) continue
        if (isLegacyColdDuplicateRecord(rec, legacySkippedAll, legacyUserEvents)) continue
        bySeq.set(rec.seq, cutLine(rec))
      }
    }
    room.log = [...bySeq.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).slice(-ROOM_LOG_MAX)
    return true
  }

  const hasSeqInIntervals = (intervals, seq) => {
    if (!Number.isInteger(seq) || intervals.length === 0) return false
    let lo = 0
    let hi = intervals.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const [from, to] = intervals[mid]
      if (seq < from) hi = mid - 1
      else if (seq > to) lo = mid + 1
      else return true
    }
    return false
  }

  const indexRoomLedgerForLegacy = (records) => {
    const rawLegacyIntervals = []
    const modernIdentityKeys = new Set()
    const modernAnchors = new Set()
    const anchorFromsById = new Map()
    const sessionSeqByRpc = new Map()
    const sessionSeqByInbox = new Map()
    const sessionSeqByEvent = new Map()
    const nonColdRpcIds = new Set()
    const nonColdInboxIds = new Set()
    const nonColdEventSeqs = new Map()
    for (const rec of records ?? []) {
      if (rec === null || typeof rec !== 'object') continue
      if (rec.event === 'round' && Number.isInteger(rec.from) && Number.isInteger(rec.to)) {
        if (Array.isArray(rec.userIdentities)) {
          for (const key of rec.userIdentities) modernIdentityKeys.add(key)
        } else if (typeof rec.anchor === 'string' && rec.anchor !== '') {
          modernAnchors.add(rec.anchor)
        } else if (rec.to >= rec.from) {
          // Only non-empty legacy rounds (`to >= from`) can cover a user line; an empty
          // legacy round (`from = N + 1, to = N`, e.g. all-[PASS] kickoff) wrote no lines
          // and must never swallow a post-upgrade message starting at `N + 1`.
          rawLegacyIntervals.push([rec.from, rec.to])
        }
        continue
      }
      if (rec.event === 'anchor' && typeof rec.id === 'string' && rec.id !== '' && Number.isInteger(rec.from)) {
        let list = anchorFromsById.get(rec.id)
        if (list === undefined) {
          list = []
          anchorFromsById.set(rec.id, list)
        }
        list.push(rec.from)
        continue
      }
      if (rec.event !== undefined) continue
      const recRpc = typeof rec.rpcId === 'string' ? rec.rpcId.trim() : ''
      const recInbox = typeof rec.messageId === 'string' ? rec.messageId.trim() : ''
      const hasEv = Number.isInteger(rec.eventSeq) && typeof rec.eventSession === 'string' && rec.eventSession !== ''
      if (rec.session === true && Number.isInteger(rec.seq)) {
        if (recRpc !== '' && !sessionSeqByRpc.has(recRpc)) sessionSeqByRpc.set(recRpc, rec.seq)
        if (recInbox !== '' && !sessionSeqByInbox.has(recInbox)) sessionSeqByInbox.set(recInbox, rec.seq)
        if (hasEv) {
          let bySeq = sessionSeqByEvent.get(rec.eventSession)
          if (bySeq === undefined) {
            bySeq = new Map()
            sessionSeqByEvent.set(rec.eventSession, bySeq)
          }
          if (!bySeq.has(rec.eventSeq)) bySeq.set(rec.eventSeq, rec.seq)
        }
      }
      if (!(rec.dispatch === 'pending' && Number.isFinite(rec.originTime))) {
        if (recRpc !== '') nonColdRpcIds.add(recRpc)
        if (recInbox !== '') nonColdInboxIds.add(recInbox)
        if (hasEv) {
          let seqs = nonColdEventSeqs.get(rec.eventSession)
          if (seqs === undefined) {
            seqs = new Set()
            nonColdEventSeqs.set(rec.eventSession, seqs)
          }
          seqs.add(rec.eventSeq)
        }
      }
    }
    const mergedLegacyIntervals = []
    if (rawLegacyIntervals.length > 0) {
      rawLegacyIntervals.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]))
      for (const [from, to] of rawLegacyIntervals) {
        const last = mergedLegacyIntervals.at(-1)
        if (last !== undefined && from <= last[1] + 1) {
          if (to > last[1]) last[1] = to
        } else {
          mergedLegacyIntervals.push([from, to])
        }
      }
    }
    return {
      mergedLegacyIntervals,
      modernIdentityKeys,
      modernAnchors,
      anchorFromsById,
      sessionSeqByRpc,
      sessionSeqByInbox,
      sessionSeqByEvent,
      nonColdRpcIds,
      nonColdInboxIds,
      nonColdEventSeqs,
    }
  }

  const isAsyncRelayCoveredByCompletedRound = (records, { rpcId, inboxId, relayAnchor, relayFrom, eventSeq, eventSession, legacyOnly = false, ledgerIndex } = {}) => {
    if (!Array.isArray(records) || records.length === 0) return false
    const index = ledgerIndex ?? indexRoomLedgerForLegacy(records)
    const normRpc = typeof rpcId === 'string' ? rpcId.trim() : ''
    const normInbox = typeof inboxId === 'string' ? inboxId.trim() : ''
    const normAnchor = typeof relayAnchor === 'string' ? relayAnchor.trim() : ''
    if (!legacyOnly) {
      const identityKeys = roomIdentityKeysOf({ inboxId: normInbox, rpcId: normRpc })
      if (identityKeys.some(key => index.modernIdentityKeys.has(key))) return true
      if (normAnchor !== '' && index.modernAnchors.has(normAnchor)) return true
    }
    if (index.mergedLegacyIntervals.length === 0) return false
    const sessionSeq = (normRpc !== '' ? index.sessionSeqByRpc.get(normRpc) : undefined)
      ?? (normInbox !== '' ? index.sessionSeqByInbox.get(normInbox) : undefined)
      ?? (Number.isInteger(eventSeq) && typeof eventSession === 'string' && eventSession !== ''
        ? index.sessionSeqByEvent.get(eventSession)?.get(eventSeq)
        : undefined)
    if (hasSeqInIntervals(index.mergedLegacyIntervals, sessionSeq)) return true
    if (hasSeqInIntervals(index.mergedLegacyIntervals, relayFrom)) return true
    const anchorFroms = normAnchor !== '' ? (index.anchorFromsById.get(normAnchor) ?? []) : []
    return anchorFroms.some(from => hasSeqInIntervals(index.mergedLegacyIntervals, from))
  }

  const summarizeRoomLedgerHistory = (room, records) => {
    const list = Array.isArray(records) ? records : []
    const fallbackLines = list.length === 0 && Array.isArray(room?.log) ? room.log : []
    const lines = list.length > 0 ? list : fallbackLines
    const coldReconstructedSeqs = new Set()
    for (const rec of list) {
      if (
        rec !== null
        && typeof rec === 'object'
        && rec.event === undefined
        && rec.dispatch === 'pending'
        && Number.isFinite(rec.originTime)
        && Number.isInteger(rec.seq)
      ) {
        coldReconstructedSeqs.add(rec.seq)
      }
    }
    let minSeq
    let maxBotReplySeq
    let hasLifecycleEvents = false
    let hasLegacyRound = false
    let maxLegacySettledSeq
    let hasLegacyUserRow = false
    let hasModernRecord = false
    const book = room?.id !== undefined ? bookOf(room.id) : undefined
    const persisted = book !== undefined && rt.readOnly?.() === undefined ? persistedCheck(book) : null
    for (const rec of list) {
      if (rec === null || typeof rec !== 'object') continue
      const isColdOnlyLifecycle = (
        (rec.dispatch === 'pending' && Number.isFinite(rec.originTime))
        || (rec.event === 'supersede' && coldReconstructedSeqs.has(rec.targetSeq))
        || (rec.event === 'dispatched' && (rec.skipped === 'legacy-round-completed' || coldReconstructedSeqs.has(rec.targetSeq)))
      )
      if (
        !isColdOnlyLifecycle
        && (rec.event === 'round'
          || rec.event === 'anchor'
          || rec.event === 'dispatched'
          || rec.event === 'supersede'
          || rec.dispatch === 'pending')
      ) {
        hasLifecycleEvents = true
      }
      if (
        !isColdOnlyLifecycle
        && (
          (rec.event === 'round' && (Array.isArray(rec.userIdentities) || (typeof rec.anchor === 'string' && rec.anchor !== '')))
          || rec.event === 'dispatched'
          || rec.dispatch === 'pending'
        )
      ) {
        hasModernRecord = true
      }
      if (
        rec.event === 'round'
        && Number.isInteger(rec.from)
        && Number.isInteger(rec.to)
        && rec.to >= rec.from
        && !Array.isArray(rec.userIdentities)
        && !(typeof rec.anchor === 'string' && rec.anchor !== '')
      ) {
        hasLegacyRound = true
        if (maxLegacySettledSeq === undefined || rec.to > maxLegacySettledSeq) {
          maxLegacySettledSeq = rec.to
        }
      }
      if (book !== undefined && isPersistedLegacyUserRow(rec, persisted)) {
        hasLegacyUserRow = true
        if (Number.isInteger(rec.seq) && (maxLegacySettledSeq === undefined || rec.seq > maxLegacySettledSeq)) {
          maxLegacySettledSeq = rec.seq
        }
      }
    }
    for (const rec of lines) {
      if (rec === null || typeof rec !== 'object' || isLedgerLifecycleEvent(rec)) continue
      if (Number.isInteger(rec.seq) && coldReconstructedSeqs.has(rec.seq)) continue
      if (list.length === 0 && book !== undefined && isPersistedLegacyUserRow(rec, null)) {
        hasLegacyUserRow = true
        if (Number.isInteger(rec.seq) && (maxLegacySettledSeq === undefined || rec.seq > maxLegacySettledSeq)) {
          maxLegacySettledSeq = rec.seq
        }
      }
      if (
        rec.kind === undefined
        && rec.botId === undefined
        && rec.schedule !== true
        && ((typeof rec.rpcId === 'string' && rec.rpcId.trim() !== '') || (typeof rec.messageId === 'string' && rec.messageId.trim() !== ''))
      ) {
        hasModernRecord = true
      }
      if (Number.isInteger(rec.seq)) {
        if (minSeq === undefined || rec.seq < minSeq) minSeq = rec.seq
        if (typeof rec.botId === 'string' && rec.botId !== '' && (maxBotReplySeq === undefined || rec.seq > maxBotReplySeq)) {
          maxBotReplySeq = rec.seq
        }
      }
    }
    return { minSeq, maxBotReplySeq, hasLifecycleEvents, hasLegacyRound, maxLegacySettledSeq, hasLegacyUserRow, hasModernRecord }
  }

  const isHistoricalAsyncRelaySettledInTruncatedLedger = (room, records, summary, { rpcId, inboxId, relayFrom, eventSeq, eventSession, ledgerIndex } = {}) => {
    if (!Number.isInteger(relayFrom)) return false
    const {
      minSeq,
      maxBotReplySeq,
      hasLifecycleEvents,
      maxLegacySettledSeq,
    } = summary ?? summarizeRoomLedgerHistory(room, records)
    // Require an explicit pre-0.4.10 legacy boundary (`relayFrom <= maxLegacySettledSeq`,
    // established by a non-empty legacy round or a persisted ID-less pre-0.4.10 user row)
    // PLUS completion/progression evidence past `relayFrom`. A truncated bot-reply-only or
    // modern-only ledger tail has no legacy boundary and must never swallow modern crashes.
    if (!Number.isInteger(maxLegacySettledSeq) || relayFrom > maxLegacySettledSeq) return false
    const seenValues = Object.values(room?.seen ?? {})
    const floorValues = Object.values(room?.cleanFloor ?? {})
    const anyMemberSeenPast = seenValues.some(seq => Number.isInteger(seq) && seq >= relayFrom)
      || floorValues.some(seq => Number.isInteger(seq) && seq >= relayFrom)
    const hasBotReplyPast = maxBotReplySeq !== undefined && maxBotReplySeq > relayFrom
    if (!anyMemberSeenPast && !hasBotReplyPast) return false
    if (!hasLifecycleEvents && Number.isInteger(room?.seq) && room.seq >= relayFrom) {
      return true
    }
    if (minSeq !== undefined && minSeq > 1 && relayFrom < minSeq) {
      const normRpc = typeof rpcId === 'string' ? rpcId.trim() : ''
      const normInbox = typeof inboxId === 'string' ? inboxId.trim() : ''
      const hasMatchingRecord = ledgerIndex !== undefined
        ? ((normRpc !== '' && ledgerIndex.nonColdRpcIds.has(normRpc))
          || (normInbox !== '' && ledgerIndex.nonColdInboxIds.has(normInbox))
          || (Number.isInteger(eventSeq) && typeof eventSession === 'string' && eventSession !== '' && ledgerIndex.nonColdEventSeqs.get(eventSession)?.has(eventSeq) === true))
        : (Array.isArray(records) && records.some(rec => (
            rec !== null
            && typeof rec === 'object'
            && rec.event === undefined
            && !(rec.dispatch === 'pending' && Number.isFinite(rec.originTime))
            && ((normRpc !== '' && typeof rec.rpcId === 'string' && rec.rpcId.trim() === normRpc)
              || (normInbox !== '' && typeof rec.messageId === 'string' && rec.messageId.trim() === normInbox)
              || (Number.isInteger(eventSeq) && rec.eventSeq === eventSeq && typeof eventSession === 'string' && eventSession !== '' && rec.eventSession === eventSession))
          )))
      if (!hasMatchingRecord) return true
    }
    return false
  }

  const computeLegacySettledEventFloor = (turns, room, records, summary, roomSid, legacyUserEvents, ledgerIndex) => {
    const info = summary ?? summarizeRoomLedgerHistory(room, records)
    let maxSettledSeq
    let maxSettledIndex = -1
    if (!info.hasLegacyRound && !info.hasLegacyUserRow) {
      return { maxSettledSeq, maxSettledIndex }
    }
    const legacyBySession = legacyUserEvents ?? (room?.id !== undefined ? collectLegacyUserEventSeqs(bookOf(room.id), records) : undefined)
    const index = ledgerIndex ?? indexRoomLedgerForLegacy(records)
    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i]
      if (turn === null || typeof turn !== 'object') continue
      let settledLegacy = hasLegacyUserEvent(legacyBySession, roomSid, turn.ev?.seq)
      if (!settledLegacy && turn.asyncRelay === true) {
        const query = {
          rpcId: turn.rpcId,
          inboxId: turn.inboxId,
          relayAnchor: turn.relayAnchor,
          relayFrom: turn.relayFrom,
          eventSeq: turn.ev?.seq,
          eventSession: roomSid,
          ledgerIndex: index,
        }
        settledLegacy = (info.hasLegacyRound && isAsyncRelayCoveredByCompletedRound(records, { ...query, legacyOnly: true }))
          || isHistoricalAsyncRelaySettledInTruncatedLedger(room, records, info, query)
      }
      if (!settledLegacy) continue
      maxSettledIndex = i
      if (Number.isInteger(turn.ev?.seq) && (maxSettledSeq === undefined || turn.ev.seq > maxSettledSeq)) {
        maxSettledSeq = turn.ev.seq
      }
    }
    return { maxSettledSeq, maxSettledIndex }
  }

  const isBeforeLegacySettledFloor = (turn, index, floor) => {
    if (floor === undefined) return false
    if (Number.isInteger(floor.maxSettledSeq) && Number.isInteger(turn?.ev?.seq)) {
      return turn.ev.seq < floor.maxSettledSeq
    }
    return floor.maxSettledIndex >= 0 && index < floor.maxSettledIndex
  }

  const isTurnSettledBeforeLegacyFloor = (turn, index, floor, historySummary) => {
    if (!isBeforeLegacySettledFloor(turn, index, floor)) return false
    if (turn?.asyncRelay !== true) return true
    return Number.isInteger(turn.relayFrom)
      && Number.isInteger(historySummary?.maxLegacySettledSeq)
      && turn.relayFrom <= historySummary.maxLegacySettledSeq
  }

  const pruneSettledLegacyColdPendingDispatches = (room, eventsBySession) => {
    const verifiedModernSeqs = new Set()
    if (
      room === undefined
      || gs.disposed
      || rt.deletingRooms?.has(room.id)
      || rt.readOnly?.() !== undefined
      || !(eventsBySession instanceof Map)
      || eventsBySession.size === 0
    ) return { pruned: 0, verifiedModernSeqs }
    const book = bookOf(room.id)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return { pruned: 0, verifiedModernSeqs }
    const records = rt.ledger?.records?.(book) ?? []
    if (records.length === 0) return { pruned: 0, verifiedModernSeqs }
    const { dispatchedAll: rawDispatchedAll } = dispatchedStateOf(records)
    const dispatchedAll = rawDispatchedAll ?? new Set()
    const cancelledIndex = cancelledIdentitiesOf(records, { book })
    const persisted = persistedCheck(book)
    const coldPending = records.filter(record => (
      record !== null
      && typeof record === 'object'
      && record.kind === undefined
      && record.botId === undefined
      && record.session !== true
      && record.event === undefined
      && record.dispatch === 'pending'
      && Number.isInteger(record.seq)
      && Number.isFinite(record.originTime)
      && dispatchedAll.has(record.seq) !== true
      && !isRoomIdentityCancelled(room, { inboxId: record.messageId, rpcId: record.rpcId, cancelledIndex })
      && persisted(record)
      && !hasInFlightRoomDrainSeq(room.id, record.seq)
    ))
    if (coldPending.length === 0) return { pruned: 0, verifiedModernSeqs }
    const historySummary = summarizeRoomLedgerHistory(room, records)
    const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
    const ledgerIndex = indexRoomLedgerForLegacy(records)
    const sessionAnalyses = new Map()
    const analyzeSession = (sid) => {
      if (sessionAnalyses.has(sid)) return sessionAnalyses.get(sid)
      const events = eventsBySession.get(sid)
      if (!Array.isArray(events) || events.length === 0) {
        sessionAnalyses.set(sid, undefined)
        return undefined
      }
      const turns = collectUnhandledNativeRoomTurns(events, { includeOpenTurn: true, includeAsyncRelayed: true })
      const legacyFloor = computeLegacySettledEventFloor(turns, room, records, historySummary, sid, legacyUserEvents, ledgerIndex)
      const byRpc = new Map()
      const byInbox = new Map()
      const bySeq = new Map()
      for (let index = 0; index < turns.length; index += 1) {
        const turn = turns[index]
        const entry = { turn, index }
        if (typeof turn.rpcId === 'string' && turn.rpcId !== '' && !byRpc.has(turn.rpcId)) byRpc.set(turn.rpcId, entry)
        if (typeof turn.inboxId === 'string' && turn.inboxId !== '' && !byInbox.has(turn.inboxId)) byInbox.set(turn.inboxId, entry)
        if (Number.isInteger(turn.ev?.seq) && !bySeq.has(turn.ev.seq)) bySeq.set(turn.ev.seq, entry)
      }
      const analysis = { sid, legacyFloor, byRpc, byInbox, bySeq }
      sessionAnalyses.set(sid, analysis)
      return analysis
    }
    const currentRoomSid = rt.sessionOfRoom(room)
    const fallbackSids = []
    if (typeof currentRoomSid === 'string' && currentRoomSid !== '') fallbackSids.push(currentRoomSid)
    for (let i = (room.parts?.length ?? 0) - 1; i >= 0; i -= 1) {
      const partSid = room.parts[i]?.sessionId
      if (typeof partSid === 'string' && partSid !== '' && !fallbackSids.includes(partSid)) fallbackSids.push(partSid)
    }
    let pruned = 0
    for (const record of coldPending) {
      const normRpc = typeof record.rpcId === 'string' ? record.rpcId.trim() : ''
      const normInbox = typeof record.messageId === 'string' ? record.messageId.trim() : ''
      const hasEventSession = typeof record.eventSession === 'string' && record.eventSession !== ''
      const candidateSids = hasEventSession ? [record.eventSession] : fallbackSids
      let matchedTurn = false
      let settled = false
      for (const sid of candidateSids) {
        const analysis = analyzeSession(sid)
        if (analysis === undefined) continue
        let matched = (normRpc !== '' ? analysis.byRpc.get(normRpc) : undefined)
          ?? (normInbox !== '' ? analysis.byInbox.get(normInbox) : undefined)
        if (matched === undefined && hasEventSession && Number.isInteger(record.eventSeq)) {
          const seqCandidate = analysis.bySeq.get(record.eventSeq)
          if (
            seqCandidate !== undefined
            && (normRpc === '' || seqCandidate.turn.rpcId === '' || seqCandidate.turn.rpcId === normRpc)
            && (normInbox === '' || seqCandidate.turn.inboxId === '' || seqCandidate.turn.inboxId === normInbox)
          ) {
            matched = seqCandidate
          }
        }
        if (matched === undefined) continue
        matchedTurn = true
        const { turn, index } = matched
        const matchedEventSeq = Number.isInteger(record.eventSeq) ? record.eventSeq : turn.ev?.seq
        if (
          hasLegacyUserEvent(legacyUserEvents, sid, matchedEventSeq)
          || isTurnSettledBeforeLegacyFloor(turn, index, analysis.legacyFloor, historySummary)
        ) {
          settled = true
        } else if (turn.asyncRelay === true) {
          const query = {
            rpcId: normRpc || turn.rpcId,
            inboxId: normInbox || turn.inboxId,
            relayAnchor: turn.relayAnchor,
            relayFrom: turn.relayFrom,
            eventSeq: matchedEventSeq,
            eventSession: sid,
            ledgerIndex,
          }
          if (
            isAsyncRelayCoveredByCompletedRound(records, { ...query, legacyOnly: true })
            || isHistoricalAsyncRelaySettledInTruncatedLedger(room, records, historySummary, query)
          ) {
            settled = true
          }
        }
        break
      }
      if (settled) {
        markRoomLedgerDispatched(room, record.seq, {
          all: true,
          skipped: 'legacy-round-completed',
          deferRoomLogPrune: true,
          knownDispatchedAll: dispatchedAll,
        })
        pruned += 1
      } else if (matchedTurn) {
        verifiedModernSeqs.add(record.seq)
      }
    }
    if (pruned > 0) {
      const updatedRecords = rt.ledger?.records?.(book) ?? []
      const { legacySkippedAll } = dispatchedStateOf(updatedRecords)
      if (pruneLegacyDuplicatesFromRoomLog(room, legacySkippedAll, legacyUserEvents)) {
        saveSoon()
      }
    }
    return { pruned, verifiedModernSeqs }
  }

  const reconstructOrphanedNativeRoomTurnsFromEvents = async (roomOrId, events, options = {}) => {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (
      room === undefined
      || gs.disposed
      || rt.deletingRooms?.has(room.id)
      || rt.readOnly?.() !== undefined
      || !Array.isArray(events)
      || events.length === 0
    ) return 0
    const roomSid = options.session?.id ?? rt.sessionOfRoom(room)
    const liveRoomAgent = ctx.get?.('agents')?.get?.(roomSid)
    const includeOpenTurn = liveRoomAgent?.status !== 'running'
    const includeAsyncRelayed = !rt.roomActive(room.id)
    const fullScan = includeOpenTurn && includeAsyncRelayed
    // Always compute `legacyFloor` over the full `includeAsyncRelayed: true` turn list so
    // an active room (`includeAsyncRelayed === false`) never loses its legacy floor and
    // reconstructs pre-0.4.10 interrupted/errored turns into `room.log`.
    const { turns: allUnhandled, closedCount } = collectUnhandledNativeRoomTurnsWithMeta(events, {
      includeOpenTurn,
      includeAsyncRelayed: true,
      session: options.session,
    })
    if (allUnhandled.length === 0) {
      if (fullScan) pendingColdRoomReconstructions.delete(room.id)
      return 0
    }
    const orphanedEntries = []
    for (let fullIndex = 0; fullIndex < allUnhandled.length; fullIndex += 1) {
      const turn = allUnhandled[fullIndex]
      if (includeAsyncRelayed || turn.asyncRelay !== true) {
        orphanedEntries.push({ turn, fullIndex })
      }
    }
    const book = bookOf(room.id)
    const readLedgerRecords = () => (
      typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)
        ? []
        : (rt.ledger?.records?.(book) ?? [])
    )
    const initialRecords = readLedgerRecords()
    const initialHistorySummary = summarizeRoomLedgerHistory(room, initialRecords)
    const initialLegacyUserEvents = collectLegacyUserEventSeqs(book, initialRecords)
    let cachedLedgerIndex = indexRoomLedgerForLegacy(initialRecords)
    let cachedCancelledIndex = cancelledIdentitiesOf(initialRecords, { book })
    let cachedRecordsRef = initialRecords
    let cachedLedgerLen = initialRecords.length
    let cachedPersistedGen = rt.ledger?.persistedGen?.(book) ?? 0
    let allRpcIds = new Set()
    let allInboxIds = new Set()
    let persistedRpcIds = new Set()
    let persistedInboxIds = new Set()
    const rebuildDispatchIndex = (records) => {
      allRpcIds = new Set()
      allInboxIds = new Set()
      persistedRpcIds = new Set()
      persistedInboxIds = new Set()
      const isPersisted = persistedCheck(book)
      for (const rec of records) {
        if (rec === null || typeof rec !== 'object' || rec.event !== undefined || rec.session === true) continue
        const rpc = typeof rec.rpcId === 'string' ? rec.rpcId.trim() : ''
        const inbox = typeof rec.messageId === 'string' ? rec.messageId.trim() : ''
        if (rpc === '' && inbox === '') continue
        const persisted = isPersisted(rec)
        if (rpc !== '') {
          allRpcIds.add(rpc)
          if (persisted) persistedRpcIds.add(rpc)
        }
        if (inbox !== '') {
          allInboxIds.add(inbox)
          if (persisted) persistedInboxIds.add(inbox)
        }
      }
    }
    rebuildDispatchIndex(initialRecords)
    let ledgerNeedsRefresh = false
    const refreshLedgerDerived = ({ force = false } = {}) => {
      if (!force && !ledgerNeedsRefresh) return cachedRecordsRef
      ledgerNeedsRefresh = false
      const records = readLedgerRecords()
      const gen = rt.ledger?.persistedGen?.(book) ?? 0
      if (records !== cachedRecordsRef || records.length !== cachedLedgerLen || gen !== cachedPersistedGen) {
        cachedRecordsRef = records
        cachedLedgerLen = records.length
        cachedPersistedGen = gen
        cachedLedgerIndex = indexRoomLedgerForLegacy(records)
        cachedCancelledIndex = cancelledIdentitiesOf(records, { book })
        rebuildDispatchIndex(records)
      }
      return cachedRecordsRef
    }
    const legacyFloor = computeLegacySettledEventFloor(
      allUnhandled,
      room,
      initialRecords,
      initialHistorySummary,
      roomSid,
      initialLegacyUserEvents,
      cachedLedgerIndex,
    )
    const hasExistingLedgerDispatch = (rpcId, inboxId, { persistedOnly = false } = {}) => {
      if (ledgerNeedsRefresh) refreshLedgerDerived()
      const rpc = typeof rpcId === 'string' ? rpcId : ''
      const inbox = typeof inboxId === 'string' ? inboxId : ''
      if (persistedOnly) {
        return (rpc !== '' && persistedRpcIds.has(rpc)) || (inbox !== '' && persistedInboxIds.has(inbox))
      }
      return (rpc !== '' && allRpcIds.has(rpc)) || (inbox !== '' && allInboxIds.has(inbox))
    }
    const noteBlockedOrigin = (ev) => {
      if (typeof options.onBlockedOriginTime !== 'function') return
      const t = Number.isFinite(ev?.time) && ev.time > 0 ? ev.time : -Infinity
      options.onBlockedOriginTime(t)
    }
    let hasDeferredAsyncRelay = false
    if (!includeAsyncRelayed) {
      const running = deps.runningRound(room.id)
      const closedTurns = includeOpenTurn ? allUnhandled.slice(0, closedCount) : allUnhandled
      for (let idx = 0; idx < closedTurns.length; idx += 1) {
        const turn = closedTurns[idx]
        if (turn.asyncRelay !== true) continue
        const { ev, rpcId, inboxId, relayAnchor, relayFrom } = turn
        const identity = { inboxId: inboxId || undefined, rpcId }
        if (hasLegacyUserEvent(initialLegacyUserEvents, roomSid, ev?.seq)) continue
        if (isTurnSettledBeforeLegacyFloor(turn, idx, legacyFloor, initialHistorySummary)) continue
        if (hasExistingLedgerDispatch(rpcId, inboxId, { persistedOnly: true })) continue
        const query = { rpcId, inboxId, relayAnchor, relayFrom, eventSeq: ev?.seq, eventSession: roomSid, ledgerIndex: cachedLedgerIndex }
        if (isAsyncRelayCoveredByCompletedRound(initialRecords, query) || isHistoricalAsyncRelaySettledInTruncatedLedger(room, initialRecords, initialHistorySummary, query)) continue
        if (isRoomIdentityCancelled(room, { ...identity, cancelledIndex: cachedCancelledIndex })) continue
        const ownedByRunning = running !== undefined && (
          running.userIdentities instanceof Set
            ? roomIdentityKeysOf(identity).some(key => running.userIdentities.has(key))
            : (typeof relayAnchor === 'string' && relayAnchor !== '' && running.anchor === relayAnchor)
        )
        if (!ownedByRunning) {
          hasDeferredAsyncRelay = true
          noteBlockedOrigin(ev)
          break
        }
      }
      if (hasDeferredAsyncRelay) pendingColdRoomReconstructions.add(room.id)
    }
    if (orphanedEntries.length === 0) {
      if (fullScan && !hasDeferredAsyncRelay) pendingColdRoomReconstructions.delete(room.id)
      return 0
    }
    let created = 0
    let hadFailure = false
    let hadConcurrentInFlight = false
    let refsByIdentity
    for (const { turn, fullIndex } of orphanedEntries) {
      const { ev, rpcId, inboxId, asyncRelay, relayAnchor, relayFrom } = turn
      const identity = { inboxId: inboxId || undefined, rpcId }
      if (hasLegacyUserEvent(initialLegacyUserEvents, roomSid, ev?.seq)) continue
      if (isTurnSettledBeforeLegacyFloor(turn, fullIndex, legacyFloor, initialHistorySummary)) continue
      if (hasExistingLedgerDispatch(rpcId, inboxId, { persistedOnly: true })) continue
      const currentRecords = refreshLedgerDerived()
      if (asyncRelay === true) {
        const query = { rpcId, inboxId, relayAnchor, relayFrom, eventSeq: ev?.seq, eventSession: roomSid, ledgerIndex: cachedLedgerIndex }
        if (isAsyncRelayCoveredByCompletedRound(currentRecords, query) || isHistoricalAsyncRelaySettledInTruncatedLedger(room, currentRecords, initialHistorySummary, query)) continue
      }
      if (isRoomIdentityCancelled(room, { ...identity, cancelledIndex: cachedCancelledIndex })) continue
      const keys = roomIdentityKeysOf(identity)
      if (
        findInFlightRoomDrain(room.id, identity) !== undefined
        || (reconstructingRoomLedger.get(room.id) !== undefined && keys.some(k => reconstructingRoomLedger.get(room.id).has(k)))
        || hasExistingLedgerDispatch(rpcId, inboxId)
      ) {
        hadConcurrentInFlight = true
        noteBlockedOrigin(ev)
        continue
      }
      if (
        liveRoomAgent?.status === 'running'
        && (rt.roomInbox.get(room.id) ?? []).some(p => p?.botId === undefined && (p.rpcId === rpcId || (inboxId !== '' && p.messageId === inboxId)))
      ) {
        hadConcurrentInFlight = true
        noteBlockedOrigin(ev)
        continue
      }
      const confirmed = Array.isArray(options.persistedEvents)
        ? eventsHaveRoomNativeUserMessage(options.persistedEvents, identity)
        : await confirmRoomNativeUserMessagePersisted(room, { rpcId, ...(inboxId !== '' ? { messageId: inboxId } : {}) }, options)
      if (gs.disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) break
      if (!confirmed) {
        hadFailure = true
        noteBlockedOrigin(ev)
        pendingColdRoomReconstructions.add(room.id)
        schedulePendingRoomLedgerRetry(room.id)
        break
      }
      if (!Array.isArray(options.persistedEvents)) refreshLedgerDerived({ force: true })
      if (hasExistingLedgerDispatch(rpcId, inboxId, { persistedOnly: true }) || isRoomIdentityCancelled(room, { ...identity, cancelledIndex: cachedCancelledIndex })) continue
      if (
        findInFlightRoomDrain(room.id, identity) !== undefined
        || hasExistingLedgerDispatch(rpcId, inboxId)
      ) {
        hadConcurrentInFlight = true
        noteBlockedOrigin(ev)
        break
      }
      let inFlight = reconstructingRoomLedger.get(room.id)
      if (inFlight !== undefined && keys.some(k => inFlight.has(k))) {
        hadConcurrentInFlight = true
        noteBlockedOrigin(ev)
        break
      }
      if (inFlight === undefined) {
        inFlight = new Set()
        reconstructingRoomLedger.set(room.id, inFlight)
      }
      for (const k of keys) inFlight.add(k)
      try {
        const text = textOf(ev.data?.content)
        const via = viaOf(ev.data?.source)
        const content = Array.isArray(ev.data?.content) ? ev.data.content : []
        const images = content.filter(block => block?.type === 'image' && block.attachment !== undefined && block.offloaded !== true).map(block => block.attachment)
        const files = content.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
        if (refsByIdentity === undefined) refsByIdentity = collectRoomSessionReferences(events)
        const references = refsOfIdentity(refsByIdentity, identity)
        const originTime = Number.isFinite(ev?.time) && ev.time > 0 ? ev.time : undefined
        const rec = appendLine(room, {
          who: 'User',
          text,
          ...(images.length > 0 ? { images } : {}),
          ...(files.length > 0 ? { files } : {}),
          ...(references !== undefined ? { hasReferences: true } : {}),
          ...(via ? { via } : {}),
          rpcId,
          ...(inboxId !== '' ? { messageId: inboxId } : {}),
          ...(Number.isInteger(ev.seq) ? { eventSeq: ev.seq, eventSession: roomSid } : {}),
          ...(originTime !== undefined ? { originTime } : {}),
          dispatch: 'pending',
        }, references)
        noteSessionClaimedSeq(room.id, rec.seq)
        const write = lineWrites.get(lineWriteKey(room, rec.seq)) ?? rt.ledger.written?.(book)
        try {
          if (write !== undefined) await write
        } catch (error) {
          clearSessionClaimedSeq(room.id, rec.seq)
          hadFailure = true
          noteBlockedOrigin(ev)
          pendingColdRoomReconstructions.add(room.id)
          schedulePendingRoomLedgerRetry(room.id)
          rt.warn?.('ds-bot: cold reconstruction of orphaned native turn for %s failed: %s', room.id, error?.message ?? error)
          break
        }
        if (!persistedCheck(book)(rec)) {
          clearSessionClaimedSeq(room.id, rec.seq)
          hadFailure = true
          noteBlockedOrigin(ev)
          pendingColdRoomReconstructions.add(room.id)
          schedulePendingRoomLedgerRetry(room.id)
          break
        }
        const currentInbox = rt.roomInbox.get(room.id)
        if (Array.isArray(currentInbox) && currentInbox.length > 0) {
          const kept = currentInbox.filter(p => !(p?.botId === undefined && (p.rpcId === rpcId || (inboxId !== '' && p.messageId === inboxId))))
          if (kept.length !== currentInbox.length) {
            if (kept.length > 0) rt.roomInbox.set(room.id, kept)
            else rt.roomInbox.delete(room.id)
          }
        }
        const currentLater = laterPosts.get(room.id)
        if (Array.isArray(currentLater) && currentLater.length > 0) {
          let changed = false
          const boundLater = currentLater.map((p) => {
            if (p?.botId === undefined && (p.rpcId === rpcId || (inboxId !== '' && p.messageId === inboxId))) {
              changed = true
              return {
                ...p,
                logged: rec.seq,
                ledgerDispatchSeq: rec.seq,
                ...(references !== undefined && p.references === undefined ? { references } : {}),
              }
            }
            return p
          })
          if (changed) laterPosts.set(room.id, boundLater)
        }
        clearFailedRoomLedgerHandover(room.id, identity)
        if (isRoomIdentityCancelled(room, identity)) {
          markRoomLedgerDispatched(room, rec.seq, { all: true, cancelled: true, rpcId, ...(inboxId !== '' ? { messageId: inboxId } : {}) })
          try { await rt.ledger.written?.(book) } catch {}
          continue
        }
        await supersedeRoomLedgerLine(room, rec, 'session-claimed', options)
        created += 1
      } finally {
        ledgerNeedsRefresh = true
        const set = reconstructingRoomLedger.get(room.id)
        if (set !== undefined) {
          for (const k of keys) set.delete(k)
          if (set.size === 0) reconstructingRoomLedger.delete(room.id)
        }
      }
    }
    if (gs.disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) {
      pendingColdRoomReconstructions.delete(room.id)
      clearPendingRoomLedgerRetry(room.id)
      return created
    }
    if (hadFailure) {
      pendingColdRoomReconstructions.add(room.id)
      schedulePendingRoomLedgerRetry(room.id)
    } else if (!hadConcurrentInFlight && fullScan && !hasDeferredAsyncRelay) {
      pendingColdRoomReconstructions.delete(room.id)
    }
    return created
  }

  const findRoomLedgerRpc = (roomId, rpcId) => {
    const handover = findRoomLedgerHandover(roomId, { rpcId })
    if (handover.persisted === true) return handover
    const trimmedRpcId = typeof rpcId === 'string' ? rpcId.trim() : ''
    if (typeof roomId === 'string' && roomId !== '' && trimmedRpcId !== '') {
      const book = bookOf(roomId)
      if (typeof rt.ledger?.hasBook !== 'function' || rt.ledger.hasBook(book)) {
        const records = rt.ledger?.records?.(book) ?? []
        const persisted = persistedCheck(book)
        for (let i = records.length - 1; i >= 0; i -= 1) {
          const rec = records[i]
          if (rec?.event !== 'dispatched' || rec.all !== true || rec.cancelled !== true) continue
          if (typeof rec.rpcId !== 'string' || rec.rpcId.trim() !== trimmedRpcId) continue
          if (persisted(rec)) return { found: true, persisted: true, cancelled: true, record: rec }
        }
      }
    }
    return handover
  }

  const roomLedgerGen = roomId => (
    typeof roomId === 'string' && roomId !== ''
      ? (rt.ledger?.persistedGen?.(bookOf(roomId)) ?? 0) + (sessionClaimedGen.get(roomId) ?? 0)
      : 0
  )

  const pruneCommittedRoomInbox = (roomOrId, agent) => {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (room === undefined || agent?.inbox === undefined || typeof agent.inbox.remove !== 'function') return 0
    let removed = 0
    for (const list of ['nextStep', 'nextTurn']) {
      const snapshot = [...(agent.inbox[list] ?? [])]
      for (const message of snapshot) {
        if (message?.source?.kind !== 'user') continue
        const inboxId = typeof message.id === 'string' && message.id !== '' ? message.id : undefined
        const rpcId = typeof message.source?.rpcId === 'string' && message.source.rpcId.trim() !== ''
          ? message.source.rpcId.trim()
          : undefined
        if (inboxId === undefined && rpcId === undefined) continue
        if (findRoomLedgerHandover(room.id, { inboxId, rpcId }).persisted !== true && !isRoomIdentityCancelPersisted(room, { inboxId, rpcId })) continue
        if (agent.inbox.remove(message.id) === true) removed += 1
      }
    }
    if (removed > 0 && agent.session !== undefined && typeof ctx.sessions?.flush === 'function') {
      void ctx.sessions.flush(agent.session).catch(() => {})
    }
    return removed
  }

  const jsonText = text => JSON.stringify(text).slice(1, -1)

  const isLegacyReply = record => record.kind === undefined && record.session !== true
    && typeof record.botId === 'string' && typeof record.text === 'string'

  function hasCompleteText(record) {
    const length = record.text.length
    if (record.length !== undefined) return length === record.length
    return length !== TEXT_KEPT && length !== TEXT_KEPT - 1
      && length !== GROUP_LINE_READ && length !== GROUP_LINE_READ - 1
  }

  const isKeptReply = record => isLegacyReply(record) && hasCompleteText(record)

  const matchesOpening = (record, opening, partial) => (partial ? record.text.startsWith(opening) : record.text === opening)
    || (!hasCompleteText(record) && opening.startsWith(record.text))

  function restoreTrimmedReplies(replies, records) {
    const restored = []
    for (const reply of replies) {
      if (!reply || typeof reply !== 'object' || reply.__omitted__) return null
      const marker = typeof reply.text === 'string' ? REPLY_ELISION.exec(reply.text) : null
      if (marker === null) { restored.push(reply); continue }
      const head = reply.text.slice(0, marker.index)
      const tail = reply.text.slice(marker.index + marker[0].length)
      const omitted = Number(marker[1])
      if (reply.kind !== undefined || head.length !== 220 || tail.length !== 80 || omitted <= 100 || REPLY_ELISION.test(tail)) return null
      const length = head.length + omitted + tail.length
      const matches = records.filter((record) => {
        if (!isLegacyReply(record) || record.botId !== reply.botId || !matchesOpening(record, head, true)) return false
        if (!hasCompleteText(record)) return record.length === undefined || record.length === length
        return record.text.length === length && record.text.endsWith(tail)
      })
      if (matches.length !== 1 || !hasCompleteText(matches[0])) return null
      restored.push({ ...reply, text: matches[0].text })
    }
    return restored
  }

  function restoreRelayWindow(preview, records, marker) {
    const suffix = preview.slice(marker.index + marker[0].length)
    if (REPLY_ELISION.test(suffix)) return null
    const head = preview.slice(0, marker.index)
    const before = parseReplies(head).replies
    const tailFragment = /^((?:[^"\\]|\\.)*)"/.exec(suffix)
    if (tailFragment === null) return null
    let after
    try { after = JSON.parse(`{"replies":[{"text":"${suffix}`).replies } catch { return null }
    if (!Array.isArray(after) || after.some(reply => !reply || typeof reply !== 'object' || reply.__omitted__)) return null
    const tail = after[0]?.text
    if (typeof tail !== 'string' || tail.length < 16 || after[0].kind !== undefined) return null

    let partial
    const headFragment = /"text"\s*:\s*"((?:[^"\\]|\\.)*)$/.exec(head)
    if (headFragment !== null) {
      try { partial = JSON.parse(`${head}"}]}`).replies.at(-1) } catch { return null }
    }
    const first = partial ?? before.findLast(reply => reply?.kind === undefined && typeof reply?.botId === 'string' && typeof reply.text === 'string')
    if (typeof first?.text !== 'string' || first.text.length < 16 || first.kind !== undefined) return null
    const starts = records.filter(record => isLegacyReply(record) && record.botId === first.botId
      && matchesOpening(record, first.text, partial !== undefined))
    const ends = records.filter(record => isKeptReply(record) && jsonText(record.text).endsWith(tailFragment[1])
      && (after[0].botId === undefined || record.botId === after[0].botId))
    if (starts.length !== 1 || ends.length !== 1 || ends[0].seq < starts[0].seq) return null
    const span = records.slice(records.indexOf(starts[0]), records.indexOf(ends[0]) + 1)
    if (!span.every((record, i) => isKeptReply(record) && record.seq === starts[0].seq + i)) return null
    const hiddenText = span.reduce((length, record) => length + jsonText(record.text).length, 0)
      - (headFragment?.[1].length ?? jsonText(first.text).length) - tailFragment[1].length
    const omitted = Number(marker[1])
    if (span.length === 1) {
      if (partial === undefined || first.text.length + tail.length >= span[0].text.length || hiddenText !== omitted) return null
    } else if (hiddenText >= omitted) return null
    const missing = partial === undefined ? span.slice(1) : span
    return [...before, ...missing.map(rowOf), ...after.slice(1)]
  }

  function groupRelayReplies(sessionId, preview) {
    if (typeof sessionId !== 'string' || typeof preview !== 'string' || preview.length > 65_536) return null
    const marker = REPLY_ELISION.exec(preview)
    if (marker === null) return null
    const room = rt.roomOf(sessionId) ?? rt.roomOf(rt.pastOwners.get(sessionId)?.roomId)
    if (room === undefined) return null
    ensureRoomLog(room)
    const book = rt.ledger.records(bookOf(room.id))
    const anchor = book.findIndex(record => record.event === 'anchor')
    const records = anchor === -1 ? book : book.slice(0, anchor)
    if (records.some((record, i) => record.seq !== i + 1)
      || (anchor === -1 ? records.length !== room.seq : book[anchor].from > records.length + 1)) return null
    const project = rows => rows?.map(line => projectRoomLine(room, line)) ?? null
    if (marker.index === 260 && preview.length - marker.index - marker[0].length === 100) {
      return project(restoreRelayWindow(preview, records, marker))
    }
    let replies
    try { replies = JSON.parse(preview)?.replies } catch { /* a cut can break JSON syntax */ }
    if (Array.isArray(replies) && replies.some(reply => typeof reply?.text === 'string' && REPLY_ELISION.test(reply.text))) {
      const restored = restoreTrimmedReplies(replies, records)
      if (restored !== null) return project(restored)
    }
    return project(restoreRelayWindow(preview, records, marker))
  }

  const groupSearch = (roomId, query, page) => {
    const room = rt.roomOf(roomId)
    if (room !== undefined) ensureRoomLog(room)
    const book = bookOf(roomId)
    const records = rt.ledger.records(book)
    const superseded = supersededSeqsOf(records)
    const { legacySkippedAll } = dispatchedStateOf(records)
    const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
    const representedRpcIds = new Set()
    const representedMessageIds = new Set()
    const active = []
    for (const record of records) {
      if (record === null || typeof record !== 'object' || record.event !== undefined) continue
      if (isSeqSuperseded(roomId, record.seq, superseded)) continue
      if (isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)) continue
      active.push(record)
      if (typeof record.rpcId === 'string' && record.rpcId.trim() !== '') representedRpcIds.add(record.rpcId.trim())
      if (typeof record.messageId === 'string' && record.messageId.trim() !== '') representedMessageIds.add(record.messageId.trim())
    }
    // If a native room turn ended before `group_relay` -> `say`, no `session: true` copy was
    // written to the ledger, leaving the superseded user handover row as the sole ledger text.
    // Retain one copy per unique message identity so `group-search` stays consistent with `room-chat`.
    for (const record of records) {
      if (
        record === null
        || typeof record !== 'object'
        || record.event !== undefined
        || record.kind !== undefined
        || record.botId !== undefined
        || record.session === true
        || !isSeqSuperseded(roomId, record.seq, superseded)
        || isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)
      ) continue
      const rpc = typeof record.rpcId === 'string' ? record.rpcId.trim() : ''
      const msgId = typeof record.messageId === 'string' ? record.messageId.trim() : ''
      if ((rpc !== '' && representedRpcIds.has(rpc)) || (msgId !== '' && representedMessageIds.has(msgId))) continue
      active.push(record)
      if (rpc !== '') representedRpcIds.add(rpc)
      if (msgId !== '') representedMessageIds.add(msgId)
    }
    active.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
    return searchGroupBook(
      active.map(line => projectRoomLine(room, line)),
      query,
      page,
    )
  }

  const rt_isRoomIdentityCancelled = (roomOrSid, identity) => {
      const resolvedId = typeof roomOrSid === 'string'
        ? (rt.roomOf(roomOrSid)?.id ?? rt.pastOwners?.get?.(roomOrSid)?.roomId ?? roomOrSid)
        : roomOrSid?.id
      return isRoomIdentityCancelled(resolvedId, identity)
    }

  const rt_logRoom = (room, line) => say(room, line)

  const rt_roomsMatchingVault = mask => Object.values(rt.state.rooms).filter(room => {
      // The matches may occur only past the preview, in immutable attachment bytes.
      const matches = line => lineOverflow(line) !== undefined || maskRoomLine(line, value => redactDeep(value, mask)) !== line
      // A retained group Session can also hold a post that hasn't reached the room ledger.
      return room.sessionId !== undefined || room.parts?.length > 0 || rt.hasGroupMemory?.(room.id)
        || rt.ledger.records(bookOf(room.id)).some(matches) || room.log?.some(matches)
    }).map(room => room.id)

  const rt_scrubGroupVaultPosts = async (mask) => {
      for (const room of Object.values(rt.state.rooms)) {
        const scrub = line => maskRoomLine(lineOverflow(line) === undefined ? line : { ...line, overflow: true }, value => redactDeep(value, mask))
        if (!await rt.ledger.mergeRecords(bookOf(room.id), [], scrub)) return false
        if (Array.isArray(room.log)) room.log = room.log.map(scrub)
      }
      return true
    }

  const rt_onRoomLine = (listener) => {
      roomLineListeners.add(listener)
      return () => roomLineListeners.delete(listener)
    }

  const rt_filterGroupLines = (roomId, lines) => {
      if (!Array.isArray(lines) || lines.length === 0) return []
      const book = bookOf(roomId)
      const records = typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)
        ? []
        : (rt.ledger?.records?.(book) ?? [])
      const { legacySkippedAll } = dispatchedStateOf(records)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      return lines.filter(record => memberLine(record) && !isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents))
    }

  const rt_groupLinesAfter = async (roomId, since) => {
      const book = bookOf(roomId)
      const records = rt.ledger.records(book)
      const { legacySkippedAll } = dispatchedStateOf(records)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      return rt.ledger.after(book, since)
        .filter(record => memberLine(record) && !isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents))
        .map(line => projectRoomLine(rt.roomOf(roomId), line))
    }

  const rt_groupLine = async (roomId, seq) => {
      const book = bookOf(roomId)
      const record = rt.ledger.record(book, seq)
      if (!memberLine(record)) return undefined
      if (record.session !== true && record.botId === undefined && record.kind === undefined && (Number.isFinite(record.originTime) || record.dispatch === 'pending')) {
        const records = rt.ledger.records(book)
        const { legacySkippedAll } = dispatchedStateOf(records)
        const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
        if (isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)) return undefined
      }
      return projectRoomLine(rt.roomOf(roomId), record)
    }

  const rt_searchGroupLog = async (roomId, query) => {
      const book = bookOf(roomId)
      const records = rt.ledger.records(book)
      const { legacySkippedAll } = dispatchedStateOf(records)
      const legacyUserEvents = collectLegacyUserEventSeqs(book, records)
      return (await rt.ledger.search(book, query, {
        filter: record => memberLine(record) && !isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents),
      })).map(line => projectRoomLine(rt.roomOf(roomId), line))
    }

  return {
    rt_groupActivityContext,
    importLegacyGroupBook,
    ensureRoomLog,
    enrichedLineText,
    memberText,
    memberTranscript,
    cutLine,
    keepGroupLine,
    dropGroupLines,
    sessionEvents,
    backfillGroupLog,
    lineWriteKey,
    maskRoomLine,
    projectRoomLine,
    rt_lineWriteKeysOf,
    appendLine,
    drawLine,
    unsavedNotice,
    toldUnsaved,
    sayUnsaved,
    say,
    rowOf,
    asWeakRef,
    derefWeakRef,
    roomLedgerScanSignature,
    matchesCleanLiveRoomScan,
    markPermanentlyUnverifiablePendingSeq,
    isPermanentlyUnverifiablePendingSeq,
    clearPermanentlyUnverifiablePendingSeq,
    roomIdentityKeysOf,
    noteFailedRoomLedgerHandover,
    hasFailedRoomLedgerHandover,
    clearFailedRoomLedgerHandover,
    hasUnpersistedRoomSupersedes,
    noteUnpersistedRoomSupersede,
    clearUnpersistedRoomSupersede,
    hasPendingRoomLedgerWork,
    clearPendingRoomLedgerRetry,
    schedulePendingRoomLedgerRetry,
    supersededSeqsOf,
    dispatchedStateOf,
    isRoomLedgerSeqCancelled,
    isRoomLedgerSeqCancelPersisted,
    trackInFlightPreStep,
    untrackInFlightPreStep,
    collectUnlandedSessionInboxUserMessages,
    isStoppedAbortTurnEnd,
    collectActiveTurnUnlandedClaimedUserMessages,
    collectAbortedStoppedUnlandedRoomClaims,
    cancelledIdentitiesOf,
    isRoomIdentityCancelled,
    isRoomIdentityCancelPersisted,
    isRoomLedgerSeqClosed,
    isParkedMessageFullyCancelled,
    pruneCancelledMemberRoomInbox,
    bumpSessionClaimedGen,
    noteSessionClaimedSeq,
    clearSessionClaimedSeq,
    isSeqSuperseded,
    matchesHandoverIdentity,
    trackInFlightRoomDrain,
    untrackInFlightRoomDrain,
    findInFlightRoomDrain,
    hasInFlightRoomDrainSeq,
    trackPendingSessionHandover,
    removePendingSessionHandover,
    trackRecoveredDispatches,
    untrackRecoveredDispatches,
    wakeSessionTurnWaiters,
    waitSessionHandover,
    sessionHasRoomUserMessage,
    liveSessionOf,
    eventsHaveRoomNativeUserMessage,
    confirmRoomNativeUserMessagePersisted,
    supersedeRoomLedgerLine,
    markRoomLedgerDispatched,
    markSlotLedgerDispatched,
    roomLedgerDispatchKey,
    roomLedgerBatchDispatchKey,
    roomLedgerIdentityKeysForSeq,
    matchesRoomLedgerDispatchSource,
    memberSessionIdsForRoom,
    findParkedRoomLedgerDelivery,
    inspectRoomLedgerReceiptInEvents,
    confirmLiveMemberReceiptsPersisted,
    readMemberSessionReceiptState,
    checkMemberRoomLedgerReceipt,
    resolveQueuedMemberLedgerDelivery,
    resolveQueuedMemberLedgerReceipt,
    reconcileRoomLedgerWithMemberSessions,
    rowsDerivedFor,
    rowsView,
    groupRows,
    isRoomLedgerUserHandoverRecord,
    handoverIndexFor,
    findRoomLedgerHandover,
    findRawActiveLedgerUserRecords,
    findMatchingRoomLedgerDispatchRecord,
    reconcileRoomLedgerWithSessionEvents,
    createUnhandledTurnScanState,
    advanceUnhandledTurnScanState,
    collectUnhandledNativeRoomTurnsWithMeta,
    collectUnhandledNativeRoomTurns,
    collectRoomSessionReferences,
    refsOfIdentity,
    isLegacyUserRowShape,
    isPersistedLegacyUserRow,
    isPersistedLegacyUserEventRow,
    collectLegacyUserEventSeqs,
    hasLegacyUserEvent,
    isLegacyColdDuplicateRecord,
    pruneLegacyDuplicatesFromRoomLog,
    hasSeqInIntervals,
    indexRoomLedgerForLegacy,
    isAsyncRelayCoveredByCompletedRound,
    summarizeRoomLedgerHistory,
    isHistoricalAsyncRelaySettledInTruncatedLedger,
    computeLegacySettledEventFloor,
    isBeforeLegacySettledFloor,
    isTurnSettledBeforeLegacyFloor,
    pruneSettledLegacyColdPendingDispatches,
    reconstructOrphanedNativeRoomTurnsFromEvents,
    findRoomLedgerRpc,
    roomLedgerGen,
    pruneCommittedRoomInbox,
    jsonText,
    isLegacyReply,
    hasCompleteText,
    isKeptReply,
    matchesOpening,
    restoreTrimmedReplies,
    restoreRelayWindow,
    groupRelayReplies,
    groupSearch,
    rt_isRoomIdentityCancelled,
    rt_logRoom,
    rt_roomsMatchingVault,
    rt_scrubGroupVaultPosts,
    rt_onRoomLine,
    rt_filterGroupLines,
    rt_groupLinesAfter,
    rt_groupLine,
    rt_searchGroupLog,
  }
}
