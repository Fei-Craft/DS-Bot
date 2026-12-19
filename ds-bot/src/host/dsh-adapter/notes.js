import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { DISPATCH_ACTIVATION_CANCEL_TIMEOUT_MS, DISPATCH_ACTIVATION_TIMEOUT_MS, DISPATCH_FLUSH_TIMEOUT_MS, SOURCE_KIND } from '../constants.js'
import { boundedDispatchStage, positiveTimeoutMs, safeDispatchErrorCode } from '../dispatch-stage.js'
import { TERMINAL_WORK_STATUSES } from '../coordination-db.js'
import { textOf } from '../text.js'
import { serviceOf } from '../services.js'
import { isMissingSessionError, threadOfPart } from '../threads.js'
import { isWakingPreStepMessage, isNotFoundSessionError, isWriteLeaseLossError } from './helpers.js'

export function createNoteDelivery({ rt, state, deps = {} }) {
  const { ctx } = rt
  const {
    appendedNativeNotes,
    fallbackYieldedSessions,
    pendingCommittedNoteFlushes,
    pendingFallbackNoteAcks,
    sessionNoteCacheById,
    sessionNoteEventCache,
  } = state

  const yieldToolTurn = (exec, reason = 'yielded') => {
    if (typeof exec?.yieldTurn === 'function') {
      exec.yieldTurn(reason)
      return
    }
    exec?.concludeTurn?.()
    const sessionId = exec?.sessionId ?? exec?.agent?.id ?? exec?.session?.id
    if (typeof sessionId === 'string' && sessionId !== '') {
      fallbackYieldedSessions.set(sessionId, { reason, at: Date.now() })
    }
  }

  const foregroundNoteGeneration = work => work?.kind === 'foreground' ? rt.botOf?.(work.botId)?.foregroundNoteGeneration : undefined

  const scopedNoteTarget = note => (
    typeof note?.payload?.targetSessionId === 'string' && note.payload.targetSessionId !== ''
      ? note.payload.targetSessionId
      : undefined
  )

  const currentNote = (work, note) => (
    work?.kind !== 'foreground'
    || scopedNoteTarget(note) !== undefined
    || note?.payload?.foregroundGeneration === foregroundNoteGeneration(work)
  )

  const noteTargetsSession = (note, sessionId) => {
    const target = scopedNoteTarget(note)
    return target === undefined || target === sessionId
  }

  const isRetiredForegroundSessionForBot = (botId, sid) => {
    if (typeof botId !== 'string' || botId === '' || typeof sid !== 'string' || sid === '') return false
    const bot = rt.botOf?.(botId)
    const live = typeof rt.chatOf === 'function' ? rt.chatOf(botId) : bot?.sessionId
    if (live === sid) return false
    return threadOfPart(bot, sid)?.thread === 'current'
  }

  const findRetiredForegroundBot = (sid, preferredBotId) => {
    if (typeof sid !== 'string' || sid === '') return undefined
    if (isRetiredForegroundSessionForBot(preferredBotId, sid)) return preferredBotId
    const direct = [
      rt.selfOf?.(sid),
      rt.chatOwners?.get?.(sid),
      rt.pastOwners?.get?.(sid)?.botId,
    ]
    for (const candidate of direct) {
      if (isRetiredForegroundSessionForBot(candidate, sid)) return candidate
    }
    const bots = rt.state?.bots
    if (bots && typeof bots === 'object') {
      for (const [key, bot] of Object.entries(bots)) {
        const botId = typeof bot?.id === 'string' && bot.id !== '' ? bot.id : key
        if (isRetiredForegroundSessionForBot(botId, sid)) return botId
      }
    }
    return undefined
  }

  const noteBelongsToSession = (work, note, sessionId) => {
    const hasSession = typeof sessionId === 'string' && sessionId !== ''
    if (hasSession && work?.botId && isRetiredForegroundSessionForBot(work.botId, sessionId)) {
      return false
    }
    const target = scopedNoteTarget(note)
    if (target !== undefined) return hasSession && target === sessionId
    if (hasSession && work?.kind === 'foreground' && typeof rt.chatOf === 'function' && rt.chatOf(work.botId) !== sessionId) {
      return false
    }
    return true
  }

  const isActiveNoteContainer = candidate => (
    candidate !== undefined
    && !TERMINAL_WORK_STATUSES.has(candidate.status)
    && candidate.status !== 'stopping'
  )

  const explicitSessionScopeForBot = (coordDb, botId, sessionId) => {
    if (typeof botId !== 'string' || botId === '' || typeof sessionId !== 'string' || sessionId === '') return { kind: 'none' }
    if (typeof rt.chatOf === 'function' && rt.chatOf(botId) === sessionId) return { kind: 'foreground' }
    const thread = threadOfPart(rt.botOf?.(botId), sessionId)
    if (thread?.thread === 'current') return { kind: 'foreground' }
    const sessionWork = coordDb && !coordDb.isClosed() && typeof coordDb.getWorkBySessionId === 'function'
      ? coordDb.getWorkBySessionId(sessionId)
      : undefined
    if (sessionWork?.botId === botId) {
      return sessionWork.kind === 'foreground'
        ? { kind: 'foreground' }
        : { kind: 'owned-non-foreground', work: sessionWork }
    }
    if (thread?.thread === 'task') return { kind: 'owned-non-foreground' }
    if (typeof rt.selfOf === 'function' && rt.selfOf(sessionId) === botId) return { kind: 'owned-non-foreground' }
    if (rt.groupOwners?.get?.(sessionId)?.botId === botId || rt.taskOwners?.get?.(sessionId)?.botId === botId) {
      return { kind: 'owned-non-foreground' }
    }
    return { kind: 'foreign' }
  }

  const explicitSessionScope = (coordDb, foregroundWork, sessionId) => (
    foregroundWork?.kind === 'foreground'
      ? explicitSessionScopeForBot(coordDb, foregroundWork.botId, sessionId)
      : { kind: 'none' }
  )

  const noteSeqKey = (workId, seq) => (
    typeof workId === 'string' && workId !== '' && Number.isInteger(seq)
      ? `${workId}:${seq}`
      : undefined
  )

  const recordAppendedNativeNote = (agent, { key, workId, seq, exchangeId } = {}) => {
    if (!agent || typeof agent !== 'object') return
    let entry = appendedNativeNotes.get(agent)
    if (entry === undefined) {
      entry = { keys: new Set(), weakExchangeIds: new Set(), seqKeys: new Set() }
      appendedNativeNotes.set(agent, entry)
    }
    const sk = noteSeqKey(workId, seq)
    const hasKey = typeof key === 'string' && key !== ''
    if (hasKey) entry.keys.add(key)
    if (sk !== undefined) entry.seqKeys.add(sk)
    if (!hasKey && sk === undefined && typeof exchangeId === 'string' && exchangeId !== '') {
      entry.weakExchangeIds.add(exchangeId)
    }
  }

  const noteStrongKey = (note) => {
    if (typeof note?.dshIdempotencyKey === 'string' && note.dshIdempotencyKey !== '') return note.dshIdempotencyKey
    if (typeof note?.dedupKey === 'string' && note.dedupKey !== '') return note.dedupKey
    return undefined
  }

  const isLegacySyntheticSourceKey = src => (
    typeof src?.coordWorkId === 'string' && src.coordWorkId !== ''
    && Number.isInteger(src?.coordNoteSeq)
    && src.idempotencyKey === `coord-note:${src.coordWorkId}:${src.coordNoteSeq}`
  )

  const sourceExplicitKey = (src, { legacyKeyCache, neededKeys } = {}) => {
    if (!src || typeof src !== 'object') return undefined
    if (src.coordSyntheticKey === true) return undefined
    if (typeof src.idempotencyKey !== 'string' || src.idempotencyKey === '') return undefined
    // Pre-upgrade (v0.4.12) session logs wrote `coord-note:<workId>:<seq>` without
    // `coordSyntheticKey` for unkeyed stored rows, and also omitted `coordExplicitKey`
    // when a caller's explicit request ID happened to match that coordinate string.
    // Disambiguate using the original SQLite row when available: preserve the key as
    // explicit only when that row stored the same strong key; otherwise keep it synthetic.
    if (src.coordExplicitKey !== true && isLegacySyntheticSourceKey(src)) {
      if (neededKeys !== undefined && !neededKeys.has(src.idempotencyKey)) return undefined
      const rowCacheKey = `${src.coordWorkId}\0${src.coordNoteSeq}`
      if (legacyKeyCache !== undefined && legacyKeyCache.has(rowCacheKey)) {
        const cached = legacyKeyCache.get(rowCacheKey)
        return cached === src.idempotencyKey ? cached : undefined
      }
      let queried = false
      let storedStrongKey
      try {
        const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
        if (db && !db.isClosed?.() && typeof db.listInbox === 'function' && src.coordNoteSeq >= 1) {
          const origRow = db.listInbox(src.coordWorkId, {
            afterSeq: src.coordNoteSeq - 1,
            kind: 'note',
            limit: 1,
          })[0]
          queried = true
          if (origRow?.seq === src.coordNoteSeq) storedStrongKey = noteStrongKey(origRow)
        }
      } catch {
        // Fall through to coordinate-only synthetic treatment if coordDb is unavailable.
      }
      if (queried && legacyKeyCache !== undefined) legacyKeyCache.set(rowCacheKey, storedStrongKey ?? null)
      return storedStrongKey === src.idempotencyKey ? src.idempotencyKey : undefined
    }
    return src.idempotencyKey
  }

  const collectNeededStrongKeys = (entries) => {
    const needed = new Set()
    for (const entry of entries) {
      const k = noteStrongKey(entry?.note) ?? (entry?.note === undefined && typeof entry?.key === 'string' && entry.key !== '' ? entry.key : undefined)
      if (k !== undefined) needed.add(k)
    }
    return needed
  }

  const explicitNoteTransportKey = key => (
    typeof key === 'string' && key.startsWith('coord-note:') ? `coord-note:key:${key}` : key
  )

  const syntheticNoteTransportKey = (workId, seq) => (
    `coord-note:row:${encodeURIComponent(String(workId))}:${seq}`
  )

  const buildStoredNoteMessage = (workId, note) => {
    const text = note.payload?.renderedText ?? note.bodyPreview ?? ''
    if (text === '') return undefined
    const storedKey = noteStrongKey(note)
    const transportKey = storedKey !== undefined
      ? explicitNoteTransportKey(storedKey)
      : syntheticNoteTransportKey(workId, note.seq)
    const files = Array.isArray(note.payload?.files) ? note.payload.files : []
    const images = Array.isArray(note.payload?.images) ? note.payload.images : []
    const senderName = note.payload?.fromName ?? note.payload?.senderName
    const exchangeId = typeof note.payload?.exchangeId === 'string' && note.payload.exchangeId !== ''
      ? note.payload.exchangeId
      : undefined
    return {
      key: storedKey,
      transportKey,
      exchangeId,
      message: createUserMessage({
        content: [
          { type: 'text', text },
          ...images.map(attachment => ({ type: 'image', attachment })),
          ...files.map(attachment => ({ type: 'file', attachment })),
        ],
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: note.payload?.role ?? 'note',
          silent: true,
          idempotencyKey: storedKey ?? transportKey,
          ...(storedKey === undefined
            ? { coordSyntheticKey: true }
            : (storedKey === `coord-note:${workId}:${note.seq}` ? { coordExplicitKey: true } : {})),
          coordWorkId: workId,
          coordNoteSeq: note.seq,
          ...(exchangeId ? { exchangeId } : {}),
          ...(typeof senderName === 'string' && senderName !== '' ? { senderName } : {}),
          ...(typeof note.payload?.workRef === 'string' && note.payload.workRef !== '' ? { workRef: note.payload.workRef } : {}),
          ...(note.senderBotId ? { senderSessionId: note.senderBotId } : {}),
        },
      }),
    }
  }

  const ownerBotIdsForSession = (coordDb, sessionId, { hintWork, sessionWork } = {}) => {
    const owners = new Set()
    const add = (id) => {
      if (typeof id === 'string' && id !== '') owners.add(id)
    }
    add(rt.chatOwners?.get?.(sessionId))
    add(rt.selfOf?.(sessionId))
    add(rt.groupOwners?.get?.(sessionId)?.botId)
    add(rt.taskOwners?.get?.(sessionId)?.botId)
    add(rt.pastOwners?.get?.(sessionId)?.botId)
    add(sessionWork?.botId)
    if (hintWork?.kind === 'foreground') {
      const scope = explicitSessionScopeForBot(coordDb, hintWork.botId, sessionId)
      if (scope.kind === 'foreground' || scope.kind === 'owned-non-foreground') add(hintWork.botId)
    }
    if (owners.size === 0) {
      const bots = rt.state?.bots
      if (bots && typeof bots === 'object') {
        for (const [key, bot] of Object.entries(bots)) {
          const botId = typeof bot?.id === 'string' && bot.id !== '' ? bot.id : key
          if (threadOfPart(bot, sessionId)?.thread === 'task' || rt.chatOf?.(botId) === sessionId) add(botId)
        }
      }
      const rooms = rt.state?.rooms
      if (rooms && typeof rooms === 'object') {
        for (const room of Object.values(rooms)) {
          for (const [botId, sid] of Object.entries(room?.sessions ?? {})) {
            if (sid === sessionId) add(botId)
          }
          for (const [botId, segments] of Object.entries(room?.segments ?? {})) {
            if (Array.isArray(segments) && segments.some(segment => segment?.sessionId === sessionId)) add(botId)
          }
        }
      }
    }
    return owners
  }

  const collectUnreadNotesForSession = (coordDb, sessionId, { hintWorkId } = {}) => {
    if (!coordDb || coordDb.isClosed() || typeof sessionId !== 'string' || sessionId === '') return []
    if (findRetiredForegroundBot(sessionId) !== undefined) return []
    const noteWorks = []
    const seenWorkIds = new Set()
    const addNoteWork = (w) => {
      if (!w || seenWorkIds.has(w.workId)) return
      let scopedOnly = false
      if (w.kind === 'foreground') {
        if (typeof rt.chatOf === 'function' && rt.chatOf(w.botId) !== sessionId) {
          // Retired foreground segments stay excluded; non-foreground Bot sessions
          // still read notes parked in `fg:<botId>` with `targetSessionId === sessionId`.
          if (threadOfPart(rt.botOf?.(w.botId), sessionId)?.thread === 'current') return
          scopedOnly = true
        }
      } else {
        if (isRetiredForegroundSessionForBot(w.botId, sessionId)) return
        if (typeof w.sessionId === 'string' && w.sessionId !== '' && w.sessionId !== sessionId) return
      }
      seenWorkIds.add(w.workId)
      noteWorks.push({ work: w, scopedOnly })
    }
    const unreadSessionWorks = typeof coordDb.listWorksWithUnreadNotesBySessionId === 'function'
      ? coordDb.listWorksWithUnreadNotesBySessionId(sessionId, { limit: 200 })
      : []
    const sessionWork = coordDb.getWorkBySessionId(sessionId) ?? unreadSessionWorks[0]
    const hintWork = typeof hintWorkId === 'string' && hintWorkId !== '' ? coordDb.getWork(hintWorkId) : undefined
    for (const botId of ownerBotIdsForSession(coordDb, sessionId, { hintWork, sessionWork })) {
      addNoteWork(coordDb.getForegroundWork(botId))
    }
    for (const w of unreadSessionWorks) addNoteWork(w)
    addNoteWork(sessionWork)
    if (hintWork !== undefined && hintWork.kind !== 'foreground' && !seenWorkIds.has(hintWork.workId)) {
      addNoteWork(hintWork)
    }
    if (noteWorks.length === 0) return []
    const unreadNotes = []
    for (const { work: w, scopedOnly } of noteWorks) {
      const listOpts = scopedOnly
        ? { unreadOnly: true, kind: 'note', targetSessionId: sessionId }
        : { unreadOnly: true, kind: 'note', noteGeneration: foregroundNoteGeneration(w), forSessionId: sessionId }
      for (const m of coordDb.listInbox(w.workId, listOpts)) {
        if (m.kind !== 'note' || m.archived === true) continue
        if (scopedOnly) {
          if (scopedNoteTarget(m) === sessionId) unreadNotes.push({ work: w, workId: w.workId, note: m })
        } else if (currentNote(w, m) && noteTargetsSession(m, sessionId)) {
          unreadNotes.push({ work: w, workId: w.workId, note: m })
        }
      }
    }
    return unreadNotes
  }

  const isNoteMessageSource = src => Boolean(
    src && typeof src === 'object'
    && (src.silent === true || src.role === 'note' || Number.isInteger(src.coordNoteSeq)),
  )

  const collectUnreadNotesForSessionByKey = (coordDb, sessionId, { idempotencyKey, exchangeId } = {}) => {
    if (!coordDb || coordDb.isClosed() || typeof sessionId !== 'string' || sessionId === '') return []
    if (findRetiredForegroundBot(sessionId) !== undefined) return []
    const hasIdem = typeof idempotencyKey === 'string' && idempotencyKey !== ''
    const hasEx = typeof exchangeId === 'string' && exchangeId !== ''
    if (!hasIdem && !hasEx) return []
    const fgWorkIds = new Set()
    const sessionWork = coordDb.getWorkBySessionId(sessionId)
    for (const botId of ownerBotIdsForSession(coordDb, sessionId, { sessionWork })) {
      const fgWork = coordDb.getForegroundWork(botId)
      if (fgWork !== undefined) fgWorkIds.add(fgWork.workId)
    }
    const candidates = []
    const seen = new Set()
    const addRow = (note) => {
      if (!note || note.kind !== 'note' || note.readAt !== null || note.archived === true) return
      const rowKey = `${note.workId}:${note.seq}`
      if (seen.has(rowKey)) return
      seen.add(rowKey)
      const work = coordDb.getWork(note.workId)
      if (work === undefined || !currentNote(work, note) || !noteBelongsToSession(work, note, sessionId)) return
      if (work.kind !== 'foreground' && typeof work.sessionId === 'string' && work.sessionId !== '' && work.sessionId !== sessionId) return
      candidates.push({ work, workId: work.workId, note })
    }
    if (typeof coordDb.findUnreadNotesByKey === 'function') {
      for (const note of coordDb.findUnreadNotesByKey({ sessionId, idempotencyKey, exchangeId })) addRow(note)
      for (const fgWorkId of fgWorkIds) {
        for (const note of coordDb.findUnreadNotesByKey({ workId: fgWorkId, idempotencyKey, exchangeId })) addRow(note)
      }
    }
    return candidates
  }

  const sourceMatchesStoredNote = (src, workId, note, key, exchangeId, keyOpts) => {
    if (!src || typeof src !== 'object') return false
    const noteSk = noteSeqKey(workId, note?.seq)
    const srcSk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
    if (noteSk !== undefined && srcSk !== undefined && noteSk === srcSk) return true
    const srcKey = sourceExplicitKey(src, keyOpts)
    const strongNoteKey = noteStrongKey(note) ?? (note === undefined && typeof key === 'string' && key !== '' ? key : undefined)
    if (srcKey !== undefined) {
      return strongNoteKey !== undefined && srcKey === strongNoteKey
    }
    // If the event carries an exact row coordinate `(coordWorkId, coordNoteSeq)` for a
    // different row without an explicit `idempotencyKey`, never fall back to `exchangeId`.
    if (srcSk !== undefined) return false
    const srcEx = typeof src.exchangeId === 'string' && src.exchangeId !== '' ? src.exchangeId : undefined
    const noteEx = typeof exchangeId === 'string' && exchangeId !== ''
      ? exchangeId
      : (typeof note?.payload?.exchangeId === 'string' && note.payload.exchangeId !== '' ? note.payload.exchangeId : undefined)
    return srcEx !== undefined && noteEx !== undefined && srcEx === noteEx
  }

  const invalidateSessionNoteEventCache = (sessionOrId) => {
    if (typeof sessionOrId === 'string' && sessionOrId !== '') {
      const ref = sessionNoteCacheById.get(sessionOrId)
      sessionNoteCacheById.delete(sessionOrId)
      const cachedSession = ref?.deref()
      if (cachedSession !== undefined) sessionNoteEventCache.delete(cachedSession)
    } else if (sessionOrId !== null && typeof sessionOrId === 'object') {
      sessionNoteEventCache.delete(sessionOrId)
    }
  }

  const scanSessionNoteEvents = (session) => {
    if (!session || typeof session !== 'object') return undefined
    const canUseSeqCursor = Number.isInteger(session.seq) && session.seq >= 0
      && typeof session.eventAt === 'function'
      && (typeof session.snapshotEvents !== 'function' || !Object.hasOwn(session, 'snapshotEvents'))
    let length
    let getAt
    let snapshotFn
    if (canUseSeqCursor) {
      length = session.seq
      getAt = index => session.eventAt(index)
      snapshotFn = null
    } else if (typeof session.snapshotEvents === 'function') {
      snapshotFn = session.snapshotEvents
      const events = snapshotFn.call(session)
      if (!Array.isArray(events)) return undefined
      length = events.length
      getAt = index => events[index]
    } else {
      return undefined
    }
    let cache = sessionNoteEventCache.get(session)
    let valid = cache !== undefined
      && cache.snapshotFn === snapshotFn
      && length >= cache.cursor
    if (valid && cache.cursor > 0) {
      const prevLast = getAt(cache.cursor - 1)
      valid = getAt(0) === cache.firstEvent
        && prevLast === cache.lastEvent
        && prevLast?.seq === cache.lastSeq
    }
    if (!valid) {
      cache = {
        snapshotFn,
        cursor: 0,
        firstEvent: undefined,
        lastEvent: undefined,
        lastSeq: undefined,
        queues: { 'next-step': [], 'next-turn': [], note: [] },
        currentTurn: undefined,
        claimedInCurrentTurn: [],
        committed: { keys: new Set(), weakExchangeIds: new Set(), seqKeys: new Set() },
        legacyCommittedByKey: new Map(),
      }
      sessionNoteEventCache.set(session, cache)
      if (typeof session.id === 'string' && session.id !== '') {
        if (sessionNoteCacheById.size >= 512) {
          for (const [sid, ref] of sessionNoteCacheById) {
            if (ref.deref() === undefined) sessionNoteCacheById.delete(sid)
          }
        }
        sessionNoteCacheById.set(session.id, new WeakRef(session))
      }
    }
    for (let i = cache.cursor; i < length; i += 1) {
      const ev = getAt(i)
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'session/end-seed' && ev.data?.inherited === true) {
        cache.queues.note.length = 0
        cache.claimedInCurrentTurn.length = 0
        continue
      }
      if (ev.type === 'turn/start') {
        cache.currentTurn = ev.data?.turn
        cache.claimedInCurrentTurn.length = 0
        continue
      }
      if (ev.type === 'turn/end') {
        cache.currentTurn = undefined
        cache.claimedInCurrentTurn.length = 0
        continue
      }
      if (ev.type === 'user/message') {
        const src = ev.data?.source
        if (!isNoteMessageSource(src)) continue
        const sk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
        if (sk !== undefined) cache.committed.seqKeys.add(sk)
        if (src.coordSyntheticKey !== true && typeof src.idempotencyKey === 'string' && src.idempotencyKey !== '') {
          if (src.coordExplicitKey !== true && isLegacySyntheticSourceKey(src)) {
            let list = cache.legacyCommittedByKey.get(src.idempotencyKey)
            if (list === undefined) cache.legacyCommittedByKey.set(src.idempotencyKey, list = [])
            list.push(src)
          } else {
            cache.committed.keys.add(src.idempotencyKey)
          }
        } else if (sk === undefined && typeof src.exchangeId === 'string' && src.exchangeId !== '') {
          cache.committed.weakExchangeIds.add(src.exchangeId)
        }
        continue
      }
      if (ev.type === 'agent/inbox/spliced' || ev.type === 'agent/inbox/note-spliced') {
        const targetName = ev.type === 'agent/inbox/note-spliced' ? 'note' : ev.data?.target
        const queue = cache.queues[targetName]
        const inserted = Array.isArray(ev.data?.inserted) ? ev.data.inserted : []
        let removed = []
        if (queue !== undefined) {
          const start = Number.isInteger(ev.data?.start) && ev.data.start >= 0 ? ev.data.start : 0
          const removedCount = Number.isInteger(ev.data?.removedCount) && ev.data.removedCount >= 0 ? ev.data.removedCount : 0
          removed = queue.splice(start, removedCount, ...inserted)
        }
        if (cache.currentTurn !== undefined && ev.data?.outcome !== 'canceled' && ev.data?.outcome !== 'cancelled') {
          for (const msg of removed) {
            if (targetName === 'note' || isNoteMessageSource(msg?.source)) cache.claimedInCurrentTurn.push(msg)
          }
        }
      }
    }
    if (length !== cache.cursor) {
      cache.cursor = length
      if (length > 0) {
        if (cache.firstEvent === undefined) cache.firstEvent = getAt(0)
        cache.lastEvent = getAt(length - 1)
        cache.lastSeq = cache.lastEvent?.seq
      } else {
        cache.firstEvent = undefined
        cache.lastEvent = undefined
        cache.lastSeq = undefined
      }
    }
    return cache
  }

  const collectAlreadyPresentNoteIdentities = (agent, extraMessages = [], { sessionId, includePendingPreStep = false, neededKeys } = {}) => {
    const keys = new Set()
    const weakExchangeIds = new Set()
    const seqKeys = new Set()
    const committedKeys = new Set()
    const committedWeakExchangeIds = new Set()
    const committedSeqKeys = new Set()
    const legacyKeyCache = new Map()
    const keyOpts = { legacyKeyCache, neededKeys }
    const addSource = (src, { committed = false } = {}) => {
      if (!src || typeof src !== 'object') return
      const sk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
      const srcKey = sourceExplicitKey(src, keyOpts)
      if (srcKey !== undefined) {
        keys.add(srcKey)
        if (committed) committedKeys.add(srcKey)
      }
      if (sk !== undefined) {
        seqKeys.add(sk)
        if (committed) committedSeqKeys.add(sk)
      }
      if (srcKey === undefined && sk === undefined && typeof src.exchangeId === 'string' && src.exchangeId !== '') {
        weakExchangeIds.add(src.exchangeId)
        if (committed) committedWeakExchangeIds.add(src.exchangeId)
      }
    }

    for (const msg of Array.isArray(extraMessages) ? extraMessages : []) {
      if (isNoteMessageSource(msg?.source)) addSource(msg.source)
    }

    const tracked = agent && typeof agent === 'object' ? appendedNativeNotes.get(agent) : undefined
    if (tracked !== undefined) {
      for (const k of tracked.keys) keys.add(k)
      for (const ex of tracked.weakExchangeIds) weakExchangeIds.add(ex)
      for (const sk of tracked.seqKeys) seqKeys.add(sk)
    }

    if (includePendingPreStep && typeof sessionId === 'string' && sessionId !== '') {
      const pendingAck = pendingFallbackNoteAcks.get(sessionId)
      for (const entry of Array.isArray(pendingAck?.entries) ? pendingAck.entries : []) {
        const sk = noteSeqKey(entry?.workId, entry?.seq)
        if (typeof entry?.key === 'string' && entry.key !== '') keys.add(entry.key)
        if (sk !== undefined) seqKeys.add(sk)
      }
    }

    const inbox = agent?.inbox
    if (inbox && typeof inbox === 'object') {
      for (const bucket of [inbox.notes, inbox.note]) {
        for (const msg of Array.isArray(bucket) ? bucket : []) addSource(msg?.source)
      }
      for (const bucket of [inbox.nextStep, inbox.nextTurn]) {
        for (const msg of Array.isArray(bucket) ? bucket : []) {
          if (isNoteMessageSource(msg?.source)) addSource(msg.source)
        }
      }
    }

    const scanned = scanSessionNoteEvents(agent?.session)
    if (scanned !== undefined) {
      if (scanned.legacyCommittedByKey.size > 0) {
        if (neededKeys !== undefined) {
          for (const key of neededKeys) {
            const sources = scanned.legacyCommittedByKey.get(key)
            if (sources === undefined) continue
            for (const src of sources) addSource(src, { committed: true })
          }
        } else {
          for (const sources of scanned.legacyCommittedByKey.values()) {
            for (const src of sources) addSource(src, { committed: true })
          }
        }
      }
      for (const msg of scanned.queues.note) addSource(msg?.source)
      for (const queue of [scanned.queues['next-step'], scanned.queues['next-turn']]) {
        for (const msg of queue) {
          if (isNoteMessageSource(msg?.source)) addSource(msg.source)
        }
      }
      if (agent?.status === 'running') {
        for (const msg of scanned.claimedInCurrentTurn) addSource(msg?.source)
      }
    }

    return {
      keys,
      weakExchangeIds,
      seqKeys,
      committedKeys,
      committedWeakExchangeIds,
      committedSeqKeys,
      cachedCommitted: scanned?.committed,
    }
  }

  const matchesNoteIdentitySets = (keySet, weakExSet, seqKeySet, workId, note, key, exchangeId) => {
    const sk = noteSeqKey(workId, note?.seq)
    if (sk !== undefined && seqKeySet.has(sk)) return true
    const strongKey = noteStrongKey(note) ?? (note === undefined && typeof key === 'string' && key !== '' ? key : undefined)
    if (strongKey !== undefined && keySet.has(strongKey)) return true
    const noteEx = typeof exchangeId === 'string' && exchangeId !== ''
      ? exchangeId
      : (typeof note?.payload?.exchangeId === 'string' && note.payload.exchangeId !== '' ? note.payload.exchangeId : undefined)
    if (noteEx !== undefined && weakExSet.has(noteEx)) return true
    return false
  }

  const matchesCachedCommitted = (already, workId, note, key, exchangeId) => (
    already.cachedCommitted !== undefined && matchesNoteIdentitySets(
      already.cachedCommitted.keys, already.cachedCommitted.weakExchangeIds, already.cachedCommitted.seqKeys,
      workId, note, key, exchangeId,
    )
  )

  const isNoteAlreadyPresent = (already, workId, note, key, exchangeId) => (
    matchesNoteIdentitySets(already.keys, already.weakExchangeIds, already.seqKeys, workId, note, key, exchangeId)
    || matchesCachedCommitted(already, workId, note, key, exchangeId)
  )

  const isNoteCommitted = (already, workId, note, key, exchangeId) => (
    matchesNoteIdentitySets(already.committedKeys, already.committedWeakExchangeIds, already.committedSeqKeys, workId, note, key, exchangeId)
    || matchesCachedCommitted(already, workId, note, key, exchangeId)
  )

  const buildCommittedNoteIndex = (events, { legacyKeyCache, neededKeys } = {}) => {
    if (!Array.isArray(events) || events.length === 0) return undefined
    const keys = new Set()
    const weakExchangeIds = new Set()
    const seqKeys = new Set()
    const keyOpts = { legacyKeyCache, neededKeys }
    for (const ev of events) {
      if (ev?.type !== 'user/message') continue
      const src = ev.data?.source
      if (!isNoteMessageSource(src)) continue
      const sk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
      const srcKey = sourceExplicitKey(src, keyOpts)
      if (srcKey !== undefined) keys.add(srcKey)
      if (sk !== undefined) seqKeys.add(sk)
      if (srcKey === undefined && sk === undefined && typeof src.exchangeId === 'string' && src.exchangeId !== '') {
        weakExchangeIds.add(src.exchangeId)
      }
    }
    return { keys, weakExchangeIds, seqKeys }
  }

  const committedIndexMatchesNote = (index, workId, note, key, exchangeId) => (
    index !== undefined
    && matchesNoteIdentitySets(index.keys, index.weakExchangeIds, index.seqKeys, workId, note, key, exchangeId)
  )

  const eventsContainCommittedNote = (events, workId, note, key, exchangeId, { legacyKeyCache } = {}) => {
    if (!Array.isArray(events) || events.length === 0) return false
    const strongNoteKey = noteStrongKey(note) ?? (note === undefined && typeof key === 'string' && key !== '' ? key : undefined)
    const keyOpts = {
      legacyKeyCache,
      neededKeys: strongNoteKey !== undefined ? new Set([strongNoteKey]) : new Set(),
    }
    for (const ev of events) {
      if (ev?.type !== 'user/message') continue
      const src = ev.data?.source
      if (!isNoteMessageSource(src)) continue
      if (sourceMatchesStoredNote(src, workId, note, key, exchangeId, keyOpts)) return true
    }
    return false
  }

  const readPersistedNoteEvidenceBounded = async (sessionId, { signal, timeoutMs = flushTimeoutMs() } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '' || state.disposed || signal?.aborted) return undefined
    const ac = new AbortController()
    let activeHandle
    let activeObs
    const closedHandles = new Set()
    const disposedObservations = new Set()
    const closeHandleOnce = (handle) => {
      const target = handle ?? activeHandle
      if (!target) return
      if (target === activeHandle) activeHandle = undefined
      if (closedHandles.has(target)) return
      closedHandles.add(target)
      try { void Promise.resolve(target.close?.()).catch(() => {}) } catch {}
    }
    const disposeObsOnce = (obs) => {
      const target = obs ?? activeObs
      if (!target) return
      if (target === activeObs) activeObs = undefined
      if (disposedObservations.has(target)) return
      disposedObservations.add(target)
      try { target?.[Symbol.dispose]?.() } catch {}
    }
    const abortAndRelease = () => {
      if (!ac.signal.aborted) ac.abort()
      closeHandleOnce()
      disposeObsOnce()
    }
    if (signal) {
      if (signal.aborted) return undefined
      signal.addEventListener('abort', abortAndRelease, { once: true })
    }
    const timer = setTimeout(abortAndRelease, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const readPersistedOnly = async () => {
      const persistence = serviceOf(ctx, 'sessionPersistence')
      if (typeof persistence?.open === 'function') {
        let handle
        try {
          handle = await persistence.open(sessionId, 'read', { signal: ac.signal })
          if (ac.signal.aborted) {
            closeHandleOnce(handle)
            return { status: 'error', error: ac.signal.reason }
          }
          activeHandle = handle
          const read = await handle.read(0, undefined, { signal: ac.signal })
          return { status: 'ok', events: Array.isArray(read?.events) ? [...read.events] : [], persisted: true, source: 'persisted' }
        } catch (error) {
          if (error?.name === 'SessionPersistenceNotFoundError' || isMissingSessionError(error) || isNotFoundSessionError(error)) {
            return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
          }
          return { status: 'error', error }
        } finally {
          closeHandleOnce(handle)
        }
      }
      const query = serviceOf(ctx, 'sessionQuery')
      if (typeof query?.observeSession === 'function') {
        let obs
        try {
          obs = await query.observeSession(sessionId, { projectionMode: 'none', signal: ac.signal })
          if (ac.signal.aborted) {
            disposeObsOnce(obs)
            return { status: 'error', error: ac.signal.reason }
          }
          activeObs = obs
          const isPrepared = obs?.source === 'prepared'
          return {
            status: 'ok',
            events: isPrepared && Array.isArray(obs?.events) ? [...obs.events] : [],
            persisted: isPrepared,
            source: isPrepared ? 'persisted' : (obs?.source === 'live' ? 'live' : 'unknown'),
          }
        } catch (error) {
          if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
            return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
          }
          return { status: 'error', error }
        } finally {
          disposeObsOnce(obs)
        }
      }
      return { status: 'unavailable' }
    }
    try {
      const evidence = await boundedDispatchStage(
        readPersistedOnly,
        'persisted note evidence',
        sessionId,
        timeoutMs,
      )
      if (evidence?.status === 'ok' && evidence.persisted === true && Array.isArray(evidence.events)) {
        return evidence.events
      }
      return undefined
    } catch {
      abortAndRelease()
      return undefined
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', abortAndRelease)
    }
  }

  const ackStoredNoteIfWritable = (coordDb, workId, note, dispatchLease = rt.teamWriteLease?.(), ackOptions = {}) => {
    if (!coordDb || !hasNoteWriteLease(coordDb, dispatchLease) || typeof coordDb.ackInboxSeq !== 'function') return false
    if (typeof workId !== 'string' || workId === '' || !Number.isInteger(note?.seq) || note?.archived === true) return false
    try {
      coordDb.ackInboxSeq(workId, note.seq, ackOptions)
      return true
    } catch {
      return false
    }
  }

  const ackCommittedNotesAfterPersist = async (sessionId, agent, candidates, {
    coordDb,
    dispatchLease = rt.teamWriteLease?.(),
    signal,
    skipFlush = false,
  } = {}) => {
    if (!Array.isArray(candidates) || candidates.length === 0 || state.disposed || signal?.aborted) return 0
    if (typeof sessionId !== 'string' || sessionId === '') return 0
    let flushConfirmed = false
    const session = agent?.status !== 'disposed' ? (agent?.session ?? deps.liveSessionForFlush(sessionId)) : undefined
    const hasEvidenceRequired = candidates.some(candidate => candidate.requireEvidence === true)
    // Snapshot live session events BEFORE flushing so any committed event accepted under
    // `flushConfirmed` is strictly known to have been present prior to the durability flush.
    const liveEvents = hasEvidenceRequired && typeof session?.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : undefined
    if (!skipFlush && session !== undefined && typeof ctx.sessions?.flush === 'function') {
      try {
        const flushed = await boundedDispatchStage(
          () => ctx.sessions.flush(session),
          'session flush',
          sessionId,
          flushTimeoutMs(),
        )
        flushConfirmed = flushed !== false
      } catch {
        flushConfirmed = false
      }
    }
    const legacyKeyCache = new Map()
    const neededKeys = collectNeededStrongKeys(candidates)
    const liveIndex = flushConfirmed
      ? buildCommittedNoteIndex(liveEvents, { legacyKeyCache, neededKeys })
      : undefined
    const needsPersistedCheck = !flushConfirmed || (
      hasEvidenceRequired && candidates.some(candidate => (
        candidate.requireEvidence === true
        && !committedIndexMatchesNote(liveIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)
      ))
    )
    let persistedEvents
    if (needsPersistedCheck && !state.disposed && !signal?.aborted) {
      persistedEvents = await readPersistedNoteEvidenceBounded(sessionId, { signal, timeoutMs: flushTimeoutMs() })
    }
    if ((!flushConfirmed && persistedEvents === undefined) || state.disposed || signal?.aborted) return 0
    const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : coordDb
    if (!latestDb || !hasNoteWriteLease(latestDb, dispatchLease)) return 0
    const persistedIndex = buildCommittedNoteIndex(persistedEvents, { legacyKeyCache, neededKeys })
    let acked = 0
    for (const candidate of candidates) {
      if (candidate.requireEvidence === true) {
        const confirmedInLive = flushConfirmed
          && committedIndexMatchesNote(liveIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)
        const confirmedOnDisk = committedIndexMatchesNote(persistedIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)
        if (!confirmedInLive && !confirmedOnDisk) continue
      } else if (!flushConfirmed && !committedIndexMatchesNote(persistedIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)) {
        continue
      }
      if (ackStoredNoteIfWritable(latestDb, candidate.workId, candidate.note, dispatchLease)) acked += 1
    }
    return acked
  }

  const retireCommittedNoteCopiesAfterFlush = (coordDb, sessionId, source) => {
    if (!isNoteMessageSource(source)) return
    const directWorkId = typeof source.coordWorkId === 'string' && source.coordWorkId !== '' ? source.coordWorkId : undefined
    const directSeq = Number.isInteger(source.coordNoteSeq) ? source.coordNoteSeq : undefined
    const hasDirectNote = directWorkId !== undefined && directSeq !== undefined
    const idempotencyKey = sourceExplicitKey(source)
    // When the event carries an exact row coordinate `(coordWorkId, coordNoteSeq)` without a
    // strong `idempotencyKey`, never query or cross-ack other rows via `exchangeId`.
    const exchangeId = !hasDirectNote && typeof source.exchangeId === 'string' && source.exchangeId !== ''
      ? source.exchangeId
      : undefined
    if (!hasDirectNote && idempotencyKey === undefined && exchangeId === undefined) return
    const dispatchLease = rt.teamWriteLease?.()
    if (!hasNoteWriteLease(coordDb, dispatchLease)) return
    const keyMatchesNow = (idempotencyKey !== undefined || exchangeId !== undefined)
      ? collectUnreadNotesForSessionByKey(coordDb, sessionId, { idempotencyKey, exchangeId })
        .filter(({ workId: noteWorkId, note }) => sourceMatchesStoredNote(source, noteWorkId, note, noteStrongKey(note), note.payload?.exchangeId))
      : []
    if (!hasDirectNote && keyMatchesNow.length === 0) return
    const flushKey = `${sessionId}\0${hasDirectNote ? `${directWorkId}:${directSeq}` : ''}\0${idempotencyKey ?? ''}\0${exchangeId ?? ''}`
    if (pendingCommittedNoteFlushes.has(flushKey)) return
    const initialSession = deps.liveSessionForFlush(sessionId)
    const run = (async () => {
      // Yield one microtask before flushing so any DSH persistence listener registered
      // after this callback has enqueued the `user/message` event into the checkpoint batch.
      await Promise.resolve()
      try {
        const midDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : coordDb
        if (state.disposed || !hasNoteWriteLease(midDb, dispatchLease)) return
        let flushConfirmed = false
        const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
        if (initialSession !== undefined
          && liveAgent?.status !== 'disposed'
          && deps.liveSessionForFlush(sessionId) === initialSession
          && typeof ctx.sessions?.flush === 'function') {
          try {
            const flushed = await boundedDispatchStage(
              () => ctx.sessions.flush(initialSession),
              'session flush',
              sessionId,
              flushTimeoutMs(),
            )
            flushConfirmed = flushed !== false
          } catch {
            flushConfirmed = false
          }
        }
        let persistedEvents
        if (!flushConfirmed && !state.disposed) {
          persistedEvents = await readPersistedNoteEvidenceBounded(sessionId, { timeoutMs: flushTimeoutMs() })
        }
        if ((!flushConfirmed && persistedEvents === undefined) || state.disposed) return
        const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : midDb
        if (!latestDb || !hasNoteWriteLease(latestDb, dispatchLease)) return
        const legacyKeyCache = new Map()
        let persistedIndex
        let persistedIndexKeys
        const getPersistedIndex = (needed) => {
          if (flushConfirmed) return undefined
          if (persistedIndex === undefined || [...needed].some(k => !persistedIndexKeys.has(k))) {
            persistedIndexKeys = new Set(needed)
            if (typeof idempotencyKey === 'string' && idempotencyKey !== '') persistedIndexKeys.add(idempotencyKey)
            persistedIndex = buildCommittedNoteIndex(persistedEvents, {
              legacyKeyCache,
              neededKeys: persistedIndexKeys,
            })
          }
          return persistedIndex
        }
        if (hasDirectNote) {
          const directRow = latestDb.listInbox(directWorkId, { afterSeq: directSeq - 1, unreadOnly: true, kind: 'note', limit: 1 })[0]
          const hasDirectRow = directRow?.seq === directSeq
          const directNote = hasDirectRow ? directRow : { seq: directSeq }
          const directKey = hasDirectRow ? noteStrongKey(directRow) : idempotencyKey
          const directEx = hasDirectRow ? directRow.payload?.exchangeId : source.exchangeId
          const directNeeded = new Set()
          if (typeof directKey === 'string' && directKey !== '') directNeeded.add(directKey)
          if (flushConfirmed || committedIndexMatchesNote(getPersistedIndex(directNeeded), directWorkId, directNote, directKey, directEx)) {
            // Single-row note ack: NEVER marks earlier unread waking messages read, and never
            // stamps `works.active_turn` (delayed flush completion could otherwise restore an
            // ended turn or clobber a newer turn's `activeTurn`).
            ackStoredNoteIfWritable(latestDb, directWorkId, directNote, dispatchLease)
          }
        }
        if (idempotencyKey !== undefined || exchangeId !== undefined) {
          const matching = collectUnreadNotesForSessionByKey(latestDb, sessionId, { idempotencyKey, exchangeId })
          const matchingIndex = matching.length > 0 ? getPersistedIndex(collectNeededStrongKeys(matching)) : undefined
          for (const { workId: noteWorkId, note } of matching) {
            const key = noteStrongKey(note)
            const exId = typeof note.payload?.exchangeId === 'string' && note.payload.exchangeId !== ''
              ? note.payload.exchangeId
              : undefined
            if (!sourceMatchesStoredNote(source, noteWorkId, note, key, exId, { legacyKeyCache })) continue
            if (!flushConfirmed && !committedIndexMatchesNote(matchingIndex, noteWorkId, note, key, exId)) {
              continue
            }
            ackStoredNoteIfWritable(latestDb, noteWorkId, note, dispatchLease)
          }
        }
      } catch (error) {
        if (!state.disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: durable flush for committed note %s on %s failed: %s', idempotencyKey ?? exchangeId ?? `${directWorkId}:${directSeq}`, sessionId, error?.message ?? error)
        }
      } finally {
        if (pendingCommittedNoteFlushes.get(flushKey) === run) pendingCommittedNoteFlushes.delete(flushKey)
      }
    })()
    pendingCommittedNoteFlushes.set(flushKey, run)
  }

  const markNoteSeenInSet = (already, workId, note, key, exchangeId) => {
    const hasKey = typeof key === 'string' && key !== ''
    const sk = noteSeqKey(workId, note.seq)
    if (hasKey) already.keys.add(key)
    if (sk !== undefined) already.seqKeys.add(sk)
    if (!hasKey && sk === undefined && typeof exchangeId === 'string' && exchangeId !== '') {
      already.weakExchangeIds.add(exchangeId)
    }
  }

  const appendStoredNotesToAgent = (agent, unreadNotes, { sessionId, committedCandidates } = {}) => {
    if (!agent || agent.status === 'disposed' || typeof agent.appendNote !== 'function') return 0
    if (!Array.isArray(unreadNotes) || unreadNotes.length === 0) return 0
    const targetSid = sessionId ?? agent.id ?? agent.session?.id
    const already = collectAlreadyPresentNoteIdentities(agent, [], {
      sessionId: targetSid,
      includePendingPreStep: agent.status === 'running',
      neededKeys: collectNeededStrongKeys(unreadNotes),
    })
    let appended = 0
    for (const { work, workId: noteWorkId, note } of unreadNotes) {
      if (work !== undefined && !currentNote(work, note)) continue
      if (!noteBelongsToSession(work, note, targetSid)) continue
      const built = buildStoredNoteMessage(noteWorkId, note)
      if (built === undefined) continue
      if (isNoteAlreadyPresent(already, noteWorkId, note, built.key, built.exchangeId)) {
        if (Array.isArray(committedCandidates) && isNoteCommitted(already, noteWorkId, note, built.key, built.exchangeId)) {
          committedCandidates.push({ workId: noteWorkId, note, key: built.key, exchangeId: built.exchangeId })
        }
        continue
      }
      const appendResult = agent.appendNote(built.message, { idempotencyKey: built.transportKey })
      if (appendResult?.alreadyDelivered === true) {
        // Do NOT mark `appendedNativeNotes` here: a cross-upgrade DSH transport-key collision
        // can report `alreadyDelivered` without actually storing this row, so leaving it out
        // of `appendedNativeNotes` keeps `agent/pre-step` fallback delivery intact unless
        // positive commit evidence confirms this exact row is durable in DSH.
        markNoteSeenInSet(already, noteWorkId, note, built.key, built.exchangeId)
        if (Array.isArray(committedCandidates)) {
          committedCandidates.push({
            workId: noteWorkId,
            note,
            key: built.key,
            exchangeId: built.exchangeId,
            requireEvidence: true,
          })
        }
        continue
      }
      recordAppendedNativeNote(agent, {
        key: built.key,
        workId: noteWorkId,
        seq: note.seq,
        exchangeId: built.exchangeId,
      })
      markNoteSeenInSet(already, noteWorkId, note, built.key, built.exchangeId)
      appended += 1
    }
    return appended
  }

  const hasNoteWriteLease = (coordDb, dispatchLease) => {
    if (state.disposed || rt.readOnly?.() !== undefined) return false
    if (coordDb) return deps.hasDispatchLease(coordDb, dispatchLease)
    if (typeof rt.teamWriteLease === 'function') {
      if (dispatchLease === undefined) return false
      if (typeof rt.assertTeamWriteLease === 'function') {
        try {
          rt.assertTeamWriteLease(dispatchLease)
        } catch (error) {
          if (isWriteLeaseLossError(error)) return false
          throw error
        }
      }
    }
    return true
  }

  const activationTimeoutMs = () => positiveTimeoutMs(rt.dispatchActivationTimeoutMs, DISPATCH_ACTIVATION_TIMEOUT_MS)

  const flushTimeoutMs = () => positiveTimeoutMs(rt.dispatchFlushTimeoutMs, DISPATCH_FLUSH_TIMEOUT_MS)

  const activationCancelTimeoutMs = () => positiveTimeoutMs(rt.dispatchActivationCancelTimeoutMs, DISPATCH_ACTIVATION_CANCEL_TIMEOUT_MS)

  async function replayPendingNotesToAgent(sessionId, {
    agent: initialAgent,
    dispatchLease,
    hintWorkId,
    resolveIfCold = false,
    flush = false,
  } = {}) {
    if (state.disposed || rt.readOnly?.() !== undefined || typeof sessionId !== 'string' || sessionId === '') return 0
    const lease = dispatchLease !== undefined ? dispatchLease : rt.teamWriteLease?.()
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.isClosed() || !hasNoteWriteLease(coordDb, lease)) return 0
    if (collectUnreadNotesForSession(coordDb, sessionId, { hintWorkId }).length === 0) return 0

    const run = async () => {
      const currentDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      if (state.disposed || !currentDb || currentDb.isClosed() || !hasNoteWriteLease(currentDb, lease)) return 0
      const live = ctx.get?.('agents')?.get?.(sessionId)
      let agent = live ?? (initialAgent?.status !== 'disposed' ? initialAgent : undefined)
      if (!agent && resolveIfCold && deps.dshCapabilities().zeroWakeNote && typeof rt.resolveAgent === 'function') {
        const actBudgetMs = activationTimeoutMs()
        agent = await boundedDispatchStage(
          () => rt.resolveAgent(sessionId, { activationTimeoutMs: actBudgetMs, activationCancelTimeoutMs: activationCancelTimeoutMs() }),
          'session activation',
          sessionId,
          actBudgetMs,
          {
            onLateRejection: (lateError, { elapsedMs }) => {
              rt.warn?.(
                'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s elapsedMs=%d errorCode=%s',
                'session activation',
                sessionId,
                elapsedMs,
                safeDispatchErrorCode(lateError),
              )
            },
          },
        ).catch(() => undefined)
      }
      if (!agent || agent.status === 'disposed' || typeof agent.appendNote !== 'function') return 0
      const postDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      if (state.disposed || !postDb || postDb.isClosed() || !hasNoteWriteLease(postDb, lease)) return 0
      const unreadNotes = collectUnreadNotesForSession(postDb, sessionId, { hintWorkId })
      if (unreadNotes.length === 0) return 0
      const committedCandidates = []
      const appended = appendStoredNotesToAgent(agent, unreadNotes, { sessionId, committedCandidates })
      if (committedCandidates.length > 0) {
        await ackCommittedNotesAfterPersist(sessionId, agent, committedCandidates, {
          coordDb: postDb,
          dispatchLease: lease,
        })
      }
      if (appended > 0 && flush && typeof ctx.sessions?.flush === 'function') {
        const flBudgetMs = flushTimeoutMs()
        await boundedDispatchStage(
          () => ctx.sessions.flush(agent.session),
          'session flush',
          sessionId,
          flBudgetMs,
          {
            onLateRejection: (lateError, { elapsedMs }) => {
              rt.warn?.(
                'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s elapsedMs=%d errorCode=%s',
                'session flush',
                sessionId,
                elapsedMs,
                safeDispatchErrorCode(lateError),
              )
            },
          },
        ).catch(() => {})
      }
      return appended
    }

    return typeof rt.withSessionLease === 'function'
      ? await rt.withSessionLease(sessionId, run)
      : await run()
  }

  async function drainPendingNotes(sessionId, { agent, flush = false } = {}) {
    try {
      return await replayPendingNotesToAgent(sessionId, {
        agent,
        resolveIfCold: true,
        flush,
      })
    } catch (error) {
      if (isWriteLeaseLossError(error)) return 0
      rt.warn?.(
        'ds-bot: draining pending silent notes for %s failed errorCode=%s',
        sessionId,
        safeDispatchErrorCode(error),
      )
      return 0
    }
  }

  async function dispatchNote(target, msgSpec, opts = {}) {
    const idempotencyKey = opts.idempotencyKey ?? opts.dedupKey ?? msgSpec?.source?.idempotencyKey ?? msgSpec?.source?.exchangeId ?? `note_${randomUUID()}`
    if (state.disposed || rt.readOnly?.() !== undefined) {
      return { delivered: false, queuedInDb: false, idempotencyKey }
    }
    const dispatchLease = rt.teamWriteLease?.()
    let coordDb
    try {
      coordDb = rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { delivered: false, queuedInDb: false, idempotencyKey }
      throw error
    }
    if (!hasNoteWriteLease(coordDb, dispatchLease)) {
      return { delivered: false, queuedInDb: false, idempotencyKey }
    }

    let workId = opts.workId
    let sessionId = opts.sessionId
    const explicitSessionId = typeof opts.sessionId === 'string' && opts.sessionId !== '' ? opts.sessionId : undefined
    let noteTargetSessionId
    let retiredForegroundTarget = false
    let parkedTerminalNote = false
    const dbOpen = Boolean(coordDb && !coordDb.isClosed())
    const rawTarget = typeof target === 'string' && target !== '' ? target : undefined
    const targetFgPrefixBotId = !workId && rawTarget !== undefined
      ? (rawTarget.startsWith('fg:') ? rawTarget.slice(3)
          : (rawTarget.startsWith('foreground:') ? rawTarget.slice('foreground:'.length) : undefined))
      : undefined
    const hasLiveOrOwnedSessionRecord = (botId, sid) => {
      if (typeof botId !== 'string' || botId === '' || typeof sid !== 'string' || sid === '') return false
      if (ctx.get?.('agents')?.get?.(sid) !== undefined) return true
      if (threadOfPart(rt.botOf?.(botId), sid)?.thread === 'task') return true
      if (rt.groupOwners?.get?.(sid)?.botId === botId || rt.taskOwners?.get?.(sid)?.botId === botId) return true
      if (typeof rt.selfOf === 'function' && rt.selfOf(sid) === botId) return true
      const rooms = rt.state?.rooms
      if (rooms && typeof rooms === 'object') {
        for (const room of Object.values(rooms)) {
          if (room?.sessions?.[botId] === sid) return true
        }
      }
      if (dbOpen && typeof coordDb.listWorksBySessionId === 'function'
        && coordDb.listWorksBySessionId(sid, { activeOnly: true, limit: 1 }).length > 0) {
        return true
      }
      return false
    }
    const shouldParkTerminalWork = (candidate, sid) => (
      candidate === undefined
      || candidate.status === 'stopping'
      || hasLiveOrOwnedSessionRecord(candidate.botId, sid)
    )
    const effectiveDedupKey = opts.dedupKey ?? idempotencyKey
    let reusedExistingNote
    const ensureFgWorkFor = (botId) => {
      if (!dbOpen || typeof botId !== 'string' || botId === '') return { work: undefined, leaseLost: false }
      const existing = coordDb.getForegroundWork(botId)
      if (existing !== undefined) return { work: existing, leaseLost: false }
      if (coordDb.readonly) return { work: undefined, leaseLost: false }
      const fgBot = rt.botOf?.(botId)
      if (fgBot === undefined) return { work: undefined, leaseLost: false }
      try {
        return {
          work: coordDb.ensureForegroundWork({
            botId: fgBot.id,
            sessionId: rt.chatOf?.(fgBot.id) ?? fgBot.sessionId ?? null,
            privacyScoped: fgBot.private === true,
            visibility: fgBot.private === true ? 'private' : 'private',
          }).work,
          leaseLost: false,
        }
      } catch (error) {
        if (isWriteLeaseLossError(error)) return { work: undefined, leaseLost: true }
        throw error
      }
    }
    let work = workId && dbOpen ? coordDb.getWork(workId) : undefined
    let addressedByWork = Boolean(workId)
    let chatBotId
    let ownChat = false
    if (!workId && rawTarget !== undefined) {
      const byAddress = dbOpen ? (coordDb.getWork(rawTarget) ?? coordDb.getWorkByLogicalAddress(rawTarget)) : undefined
      addressedByWork = byAddress !== undefined
      work = byAddress ?? (dbOpen ? coordDb.getWorkBySessionId(rawTarget) : undefined)
      chatBotId = byAddress === undefined ? rt.chatOwners?.get?.(rawTarget) : undefined
      if (byAddress === undefined && chatBotId === undefined && work?.botId && rt.chatOf?.(work.botId) === rawTarget) {
        chatBotId = work.botId
      }
      // A delegation can share the Bot's own session. Only that live chat can
      // fall back to foreground; explicit work addresses keep their scope.
      ownChat = chatBotId !== undefined && rt.chatOf?.(chatBotId) === rawTarget
      if (ownChat && work?.kind !== 'foreground' && !isActiveNoteContainer(work)) work = undefined
      workId = work?.workId
    }
    const rawTargetSessionId = !addressedByWork && targetFgPrefixBotId === undefined ? rawTarget : undefined
    const initialBotId = work?.botId ?? targetFgPrefixBotId ?? (ownChat ? chatBotId : undefined)
      ?? (rawTargetSessionId !== undefined ? findRetiredForegroundBot(rawTargetSessionId) : undefined)
    if (explicitSessionId !== undefined && initialBotId !== undefined) {
      const sameNonRetiredWorkSession = work?.sessionId === explicitSessionId
        && !isRetiredForegroundSessionForBot(initialBotId, explicitSessionId)
      if (!sameNonRetiredWorkSession && explicitSessionScopeForBot(coordDb, initialBotId, explicitSessionId).kind === 'foreign') {
        return { delivered: false, queuedInDb: false, idempotencyKey }
      }
    }
    const tryReuseExistingNote = (sourceWorkId, botId, sid) => {
      if (!dbOpen || coordDb.readonly || typeof coordDb.findNoteByKey !== 'function') return false
      const existing = coordDb.findNoteByKey({
        workId: sourceWorkId,
        botId,
        sessionId: sid,
        dedupKey: effectiveDedupKey,
        idempotencyKey,
      })
      if (existing === undefined) return false
      const existingWork = existing.workId === work?.workId ? work : coordDb.getWork(existing.workId)
      const sameSession = existingWork?.sessionId === sid || scopedNoteTarget(existing) === sid
      if (!sameSession || !noteBelongsToSession(existingWork, existing, sid)) return false
      work = existingWork ?? work
      workId = existing.workId
      noteTargetSessionId = scopedNoteTarget(existing)
      sessionId ??= sid
      reusedExistingNote = existing
      return true
    }
    const candidateSessionId = explicitSessionId ?? rawTargetSessionId ?? work?.sessionId
    const retiredBotId = candidateSessionId !== undefined
      ? findRetiredForegroundBot(candidateSessionId, initialBotId)
      : undefined
    if (retiredBotId !== undefined && (initialBotId === undefined || retiredBotId === initialBotId)) {
      // Retired `/new-part` DM segments (even when addressed by raw sessionId or via a
      // historical task workId) stay queued on `fg:<botId>` for the live foreground part
      // to drain and never write into or cold-activate the retired segment.
      retiredForegroundTarget = true
      noteTargetSessionId = undefined
      const ensured = ensureFgWorkFor(retiredBotId)
      if (ensured.leaseLost) return { delivered: false, queuedInDb: false, idempotencyKey }
      work = ensured.work
      workId = work?.workId
    } else if (work !== undefined && work.kind !== 'foreground') {
      if (!isActiveNoteContainer(work)) {
        const parkSessionId = explicitSessionId ?? rawTargetSessionId ?? work.sessionId
        const parkScope = parkSessionId !== undefined && work.botId
          ? explicitSessionScopeForBot(coordDb, work.botId, parkSessionId)
          : { kind: 'none' }
        if (parkScope.kind === 'foreign') {
          return { delivered: false, queuedInDb: false, idempotencyKey }
        }
        if (parkScope.kind === 'owned-non-foreground') {
          // Never archive non-foreground notes onto a reachable terminal or stopping work;
          // park them unread on `fg:<botId>` with `targetSessionId` (and no foregroundGeneration).
          // Terminal works targeting an unreachable session with no live agent, active work, or
          // Bot/room record keep archiving regardless of addressing form (logicalAddress, workId,
          // or raw sessionId) so unreachable notes cannot mark the ledger delivered or stall
          // `fg:<botId>`'s consumed watermark; finished own-chat works also keep archiving (#3204).
          if (shouldParkTerminalWork(work, parkSessionId) && !tryReuseExistingNote(work.workId, work.botId, parkSessionId)) {
            const ensured = ensureFgWorkFor(work.botId)
            if (ensured.leaseLost) return { delivered: false, queuedInDb: false, idempotencyKey }
            if (ensured.work !== undefined) {
              work = ensured.work
              workId = work.workId
              noteTargetSessionId = parkSessionId
              parkedTerminalNote = true
            }
          }
        }
      }
    } else if (!workId && !work) {
      const fgBotId = targetFgPrefixBotId ?? (ownChat ? chatBotId : undefined)
      const fgBot = fgBotId ? rt.botOf?.(fgBotId) : undefined
      if (fgBot !== undefined) {
        const explicitScope = explicitSessionId !== undefined
          ? explicitSessionScopeForBot(coordDb, fgBot.id, explicitSessionId)
          : undefined
        if (explicitScope?.kind === 'foreign') {
          return { delivered: false, queuedInDb: false, idempotencyKey }
        }
        if (explicitScope?.kind === 'owned-non-foreground' && isActiveNoteContainer(explicitScope.work)) {
          work = explicitScope.work
          workId = work.workId
          noteTargetSessionId = explicitSessionId
        } else if (explicitScope?.kind === 'owned-non-foreground' && explicitScope.work !== undefined && !shouldParkTerminalWork(explicitScope.work, explicitSessionId)) {
          work = explicitScope.work
          workId = work.workId
        } else if (explicitScope?.kind === 'owned-non-foreground' && tryReuseExistingNote(explicitScope.work?.workId, fgBot.id, explicitSessionId)) {
          // Reused existing non-archived session note without parking a duplicate copy on `fg:<botId>`.
        } else if (dbOpen && !coordDb.readonly) {
          const ensured = ensureFgWorkFor(fgBot.id)
          if (ensured.leaseLost) return { delivered: false, queuedInDb: false, idempotencyKey }
          work = ensured.work
          workId = work?.workId
        } else if (explicitScope?.kind === 'owned-non-foreground') {
          noteTargetSessionId = explicitSessionId
        }
      }
    }
    if (!retiredForegroundTarget && !parkedTerminalNote && reusedExistingNote === undefined && work?.kind === 'foreground' && explicitSessionId !== undefined) {
      const scope = explicitSessionScope(coordDb, work, explicitSessionId)
      if (scope.kind === 'owned-non-foreground') {
        // Never re-bind onto a reachable terminal or stopping work: `receiveMessage` auto-archives
        // notes on terminal works, which hides them from SQLite fallback drains. Unreachable
        // terminal works archive directly instead of stranding a scoped note on `fg:<botId>`.
        if (isActiveNoteContainer(scope.work)) {
          noteTargetSessionId = explicitSessionId
          workId = scope.work.workId
          work = scope.work
        } else if (scope.work !== undefined && !shouldParkTerminalWork(scope.work, explicitSessionId)) {
          workId = scope.work.workId
          work = scope.work
        } else if (!tryReuseExistingNote(scope.work?.workId, work.botId, explicitSessionId)) {
          noteTargetSessionId = explicitSessionId
        }
      } else if (scope.kind === 'foreign') {
        return { delivered: false, queuedInDb: false, idempotencyKey }
      }
    }
    const generation = noteTargetSessionId === undefined ? foregroundNoteGeneration(work) : undefined
    sessionId ??= noteTargetSessionId ?? (generation !== undefined ? rt.chatOf?.(work.botId) : undefined) ?? (opts.workId ? undefined : work?.sessionId)
    if (!sessionId && typeof target === 'string') {
      sessionId = rt.resolveLogicalSession?.(target) ?? target
    }

    let queuedInDb = false
    let note
    if (reusedExistingNote !== undefined) {
      note = reusedExistingNote
      queuedInDb = reusedExistingNote.archived !== true
    } else if (workId && coordDb && !coordDb.readonly && !coordDb.isClosed()) {
      const renderedText = typeof msgSpec === 'string'
        ? msgSpec
        : (typeof msgSpec?.text === 'string' ? msgSpec.text : textOf(msgSpec?.content))
      const contentBlocks = Array.isArray(msgSpec?.content) ? msgSpec.content : []
      const msgFiles = contentBlocks.filter(b => b?.type === 'file' && b.attachment !== undefined).map(b => b.attachment)
      const msgImages = contentBlocks.filter(b => b?.type === 'image' && b.attachment !== undefined).map(b => b.attachment)
      const basePayload = opts.payload && typeof opts.payload === 'object' ? opts.payload : {}
      const notePayload = {
        ...basePayload,
        renderedText,
        ...(basePayload.role === undefined && typeof msgSpec?.source?.role === 'string' ? { role: msgSpec.source.role } : {}),
        ...(basePayload.exchangeId === undefined && typeof msgSpec?.source?.exchangeId === 'string' ? { exchangeId: msgSpec.source.exchangeId } : {}),
        ...(basePayload.fromName === undefined && basePayload.senderName === undefined && typeof msgSpec?.source?.senderName === 'string' ? { senderName: msgSpec.source.senderName } : {}),
        ...(basePayload.workRef === undefined && typeof msgSpec?.source?.workRef === 'string' ? { workRef: msgSpec.source.workRef } : {}),
        ...(!Array.isArray(basePayload.files) && msgFiles.length > 0 ? { files: msgFiles } : {}),
        ...(!Array.isArray(basePayload.images) && msgImages.length > 0 ? { images: msgImages } : {}),
        ...(generation !== undefined ? { foregroundGeneration: generation } : {}),
      }
      if (noteTargetSessionId !== undefined) {
        notePayload.targetSessionId = noteTargetSessionId
        delete notePayload.foregroundGeneration
      } else {
        delete notePayload.targetSessionId
      }
      try {
        const recv = coordDb.receiveMessage({
          workId,
          kind: 'note',
          dedupKey: effectiveDedupKey,
          senderAddress: opts.senderAddress,
          senderBotId: opts.senderBotId,
          bodyPreview: opts.bodyPreview ?? renderedText.slice(0, 400),
          payload: notePayload,
          dshIdempotencyKey: idempotencyKey,
          wake: false,
        })
        note = recv?.message
        queuedInDb = recv?.archived !== true
      } catch (error) {
        if (isWriteLeaseLossError(error)) return { delivered: false, queuedInDb: false, idempotencyKey }
        throw error
      }
    }

    const archivedScopedNote = note !== undefined
      && !queuedInDb
      && note.archived === true
      && noteTargetSessionId !== undefined
      && typeof sessionId === 'string'
      && sessionId !== ''
      && scopedNoteTarget(note) === sessionId
    if (
      retiredForegroundTarget
      || (reusedExistingNote !== undefined && reusedExistingNote.readAt != null)
      || (note !== undefined && !archivedScopedNote && (!queuedInDb || note.readAt != null))
    ) {
      return { delivered: false, queuedInDb, idempotencyKey }
    }
    if (sessionId) {
      if (findRetiredForegroundBot(sessionId, work?.botId ?? initialBotId) !== undefined) {
        return { delivered: false, queuedInDb, idempotencyKey }
      }
      if (work?.kind === 'foreground' && noteTargetSessionId === undefined && typeof rt.chatOf === 'function' && rt.chatOf(work.botId) !== sessionId) {
        return { delivered: false, queuedInDb, idempotencyKey }
      }
      const runNative = async () => {
        const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
        const actBudgetMs = activationTimeoutMs()
        let actTimedOut = false
        const actStartedAt = performance.now()
        const agent = liveAgent ?? (deps.dshCapabilities().zeroWakeNote && typeof rt.resolveAgent === 'function'
          ? await boundedDispatchStage(
              () => rt.resolveAgent(sessionId, { activationTimeoutMs: actBudgetMs, activationCancelTimeoutMs: activationCancelTimeoutMs() }),
              'session activation',
              sessionId,
              actBudgetMs,
              {
                onTimeout: ({ elapsedMs, timeoutMs }) => {
                  actTimedOut = true
                  rt.warn?.(
                    'ds-bot: dispatchNote stage timed out stage=%s sessionId=%s idempotencyKey=%s queuedInDb=%s elapsedMs=%d budgetMs=%d',
                    'session activation',
                    sessionId,
                    idempotencyKey,
                    queuedInDb,
                    elapsedMs,
                    Math.round(timeoutMs),
                  )
                },
                onLateRejection: (lateError, { elapsedMs }) => {
                  rt.warn?.(
                    'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s idempotencyKey=%s elapsedMs=%d errorCode=%s',
                    'session activation',
                    sessionId,
                    idempotencyKey,
                    elapsedMs,
                    safeDispatchErrorCode(lateError),
                  )
                },
                onLateSettle: ({ rejected, value: lateAgent }) => {
                  if (rejected || !lateAgent) return
                  void replayPendingNotesToAgent(sessionId, {
                    agent: lateAgent,
                    dispatchLease,
                    hintWorkId: workId,
                    flush: true,
                  }).catch((lateReplayError) => {
                    rt.warn?.(
                      'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s idempotencyKey=%s elapsedMs=%d errorCode=%s',
                      'note replay',
                      sessionId,
                      idempotencyKey,
                      Math.max(0, Math.round(performance.now() - actStartedAt)),
                      safeDispatchErrorCode(lateReplayError),
                    )
                  })
                },
              },
            ).catch((error) => {
              if (!actTimedOut && error?.code === 'session/activation-timeout') {
                rt.warn?.(
                  'ds-bot: dispatchNote stage timed out stage=%s sessionId=%s idempotencyKey=%s queuedInDb=%s elapsedMs=%d budgetMs=%d',
                  'session activation',
                  sessionId,
                  idempotencyKey,
                  queuedInDb,
                  Math.max(0, Math.round(performance.now() - actStartedAt)),
                  Math.round(actBudgetMs),
                )
              }
              return undefined
            })
          : undefined)
        const currentDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : coordDb
        if ((coordDb && (!currentDb || currentDb.isClosed())) || !hasNoteWriteLease(currentDb ?? coordDb, dispatchLease)) {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        const liveNow = ctx.get?.('agents')?.get?.(sessionId)
        const targetAgent = liveNow ?? agent
        if (!targetAgent || targetAgent.status === 'disposed' || typeof targetAgent.appendNote !== 'function') {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        const latestWork = (workId && currentDb && !currentDb.isClosed())
          ? (currentDb.getWork(workId) ?? work)
          : work
        if (findRetiredForegroundBot(sessionId, latestWork?.botId ?? work?.botId ?? initialBotId) !== undefined) {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        if (latestWork?.kind === 'foreground') {
          const explicitScope = noteTargetSessionId !== undefined && sessionId === noteTargetSessionId
            ? explicitSessionScope(currentDb ?? coordDb, latestWork, sessionId)
            : undefined
          if (explicitScope !== undefined) {
            if (explicitScope.kind !== 'owned-non-foreground') {
              return { delivered: false, queuedInDb, idempotencyKey }
            }
          } else if (typeof rt.chatOf === 'function' && rt.chatOf(latestWork.botId) !== sessionId) {
            return { delivered: false, queuedInDb, idempotencyKey }
          }
        } else if (typeof latestWork?.sessionId === 'string' && latestWork.sessionId !== '' && latestWork.sessionId !== sessionId) {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        if (note !== undefined) {
          if ((!queuedInDb && !archivedScopedNote) || !currentNote(latestWork, note)) {
            return { delivered: false, queuedInDb, idempotencyKey }
          }
          if (workId && currentDb && !currentDb.isClosed() && Number.isInteger(note.seq) && typeof currentDb.listInbox === 'function') {
            const storedRow = currentDb.listInbox(workId, {
              afterSeq: note.seq - 1,
              ...(archivedScopedNote ? {} : { unreadOnly: true }),
              includeNotes: true,
              limit: 1,
            })[0]
            const rowStateValid = storedRow !== undefined && (archivedScopedNote
              ? storedRow.archived === true
              : (storedRow.readAt == null && storedRow.archived !== true))
            if (!rowStateValid || storedRow.seq !== note.seq || storedRow.kind !== 'note' || !currentNote(latestWork, storedRow) || !noteBelongsToSession(latestWork, storedRow, sessionId)) {
              return { delivered: false, queuedInDb, idempotencyKey }
            }
          }
        }
        const baseMsg = typeof msgSpec === 'string'
          ? createUserMessage({
              content: [{ type: 'text', text: msgSpec }],
              source: {
                kind: SOURCE_KIND,
                form: 'relay',
                role: 'note',
                silent: true,
              },
            })
          : msgSpec
        const userMessage = {
          ...baseMsg,
          source: {
            ...(baseMsg?.source ?? { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true }),
            idempotencyKey,
            ...(workId && Number.isInteger(note?.seq) && idempotencyKey === `coord-note:${workId}:${note.seq}` ? { coordExplicitKey: true } : {}),
            ...(workId ? { coordWorkId: workId } : {}),
            ...(Number.isInteger(note?.seq) ? { coordNoteSeq: note.seq } : {}),
          },
        }
        const singleNeededKeys = collectNeededStrongKeys([{ note, key: idempotencyKey }])
        const already = collectAlreadyPresentNoteIdentities(targetAgent, [], {
          sessionId,
          includePendingPreStep: targetAgent.status === 'running',
          neededKeys: singleNeededKeys,
        })
        if (isNoteAlreadyPresent(already, workId, note, idempotencyKey, userMessage.source?.exchangeId)) {
          if (note !== undefined && queuedInDb && !archivedScopedNote
            && isNoteCommitted(already, workId, note, idempotencyKey, userMessage.source?.exchangeId)) {
            await ackCommittedNotesAfterPersist(
              sessionId,
              targetAgent,
              [{ workId, note, key: idempotencyKey, exchangeId: userMessage.source?.exchangeId }],
              { coordDb: currentDb, dispatchLease },
            )
          }
          return { delivered: true, queuedInDb, idempotencyKey }
        }
        const appendResult = targetAgent.appendNote(userMessage, { idempotencyKey: explicitNoteTransportKey(idempotencyKey) })
        const reportedAlreadyDelivered = appendResult?.alreadyDelivered === true
        if (!reportedAlreadyDelivered) {
          recordAppendedNativeNote(targetAgent, {
            key: idempotencyKey,
            workId,
            seq: note?.seq,
            exchangeId: userMessage.source?.exchangeId,
          })
        }
        const preFlushLiveEvents = reportedAlreadyDelivered && typeof targetAgent.session?.snapshotEvents === 'function'
          ? targetAgent.session.snapshotEvents()
          : undefined
        let flushConfirmed = false
        if (typeof ctx.sessions?.flush === 'function') {
          const flBudgetMs = flushTimeoutMs()
          try {
            const flushed = await boundedDispatchStage(
              () => ctx.sessions.flush(targetAgent.session),
              'session flush',
              sessionId,
              flBudgetMs,
              {
                onTimeout: ({ elapsedMs, timeoutMs }) => {
                  rt.warn?.(
                    'ds-bot: dispatchNote stage timed out stage=%s sessionId=%s idempotencyKey=%s queuedInDb=%s elapsedMs=%d budgetMs=%d',
                    'session flush',
                    sessionId,
                    idempotencyKey,
                    queuedInDb,
                    elapsedMs,
                    Math.round(timeoutMs),
                  )
                },
                onLateRejection: (lateError, { elapsedMs }) => {
                  rt.warn?.(
                    'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s idempotencyKey=%s elapsedMs=%d errorCode=%s',
                    'session flush',
                    sessionId,
                    idempotencyKey,
                    elapsedMs,
                    safeDispatchErrorCode(lateError),
                  )
                },
              },
            )
            flushConfirmed = flushed !== false
          } catch {
            flushConfirmed = false
          }
        }
        if (reportedAlreadyDelivered) {
          // A preserved pre-upgrade DSH dedup entry can return `alreadyDelivered: true` for a
          // colliding transport key without writing this note. Require positive commit evidence
          // for THIS note before acknowledging SQLite, and confirm actual presence before
          // reporting `delivered: true`.
          const noteExchangeId = userMessage.source?.exchangeId
          const legacyKeyCache = new Map()
          const confirmedInLive = flushConfirmed
            && Array.isArray(preFlushLiveEvents)
            && eventsContainCommittedNote(preFlushLiveEvents, workId, note, idempotencyKey, noteExchangeId, { legacyKeyCache })
          let confirmedOnDisk = false
          if (!confirmedInLive && !state.disposed) {
            const persistedEvents = await readPersistedNoteEvidenceBounded(sessionId, { timeoutMs: flushTimeoutMs() })
            confirmedOnDisk = Array.isArray(persistedEvents)
              && eventsContainCommittedNote(persistedEvents, workId, note, idempotencyKey, noteExchangeId, { legacyKeyCache })
          }
          const confirmedCommitted = confirmedInLive || confirmedOnDisk
          if (confirmedCommitted && note !== undefined && queuedInDb && !archivedScopedNote) {
            const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : currentDb
            ackStoredNoteIfWritable(latestDb, workId, note, dispatchLease)
          }
          let confirmedPresent = confirmedCommitted
          if (!confirmedPresent) {
            const postAlready = collectAlreadyPresentNoteIdentities(targetAgent, [], {
              sessionId,
              includePendingPreStep: targetAgent.status === 'running',
              neededKeys: singleNeededKeys,
            })
            confirmedPresent = isNoteAlreadyPresent(postAlready, workId, note, idempotencyKey, noteExchangeId)
          }
          return { delivered: confirmedPresent, queuedInDb, idempotencyKey }
        }
        return { delivered: true, queuedInDb, idempotencyKey }
      }
      return typeof rt.withSessionLease === 'function'
        ? await rt.withSessionLease(sessionId, runNative)
        : await runNative()
    }
    return { delivered: false, queuedInDb, idempotencyKey }
  }

  const moveSilentNotes = async (fromSessionId, toSessionId) => {
    if (typeof fromSessionId !== 'string' || fromSessionId === '' || typeof toSessionId !== 'string' || toSessionId === '' || fromSessionId === toSessionId) return
    invalidateSessionNoteEventCache(fromSessionId)
    invalidateSessionNoteEventCache(toSessionId)
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return
    try {
      const works = coordDb.listWorks({ limit: 500 }).filter(w => w.sessionId === fromSessionId)
      if (works.length > 0) {
        coordDb.transaction(() => {
          for (const w of works) coordDb.rebindSession(w.workId, toSessionId)
        })
      }
    } catch { /* best-effort */ }
  }

  function retireForegroundNotes(botId, freshId) {
    invalidateSessionNoteEventCache(freshId)
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return
    const work = coordDb.getForegroundWork(botId)
    if (work === undefined) return
    coordDb.transaction(() => {
      for (const note of coordDb.listInbox(work.workId, { unreadOnly: true, kind: 'note', limit: Infinity })) {
        if (note.kind === 'note' && !currentNote(work, note)) coordDb.ackInboxSeq(work.workId, note.seq)
      }
      coordDb.rebindSession(work.workId, freshId)
    })
  }

  const handlePreStep = async ({ agent, step, messages, signal }, next) => {
    const id = agent?.id ?? agent?.session?.id
    if (id !== undefined && step > 1 && fallbackYieldedSessions.has(id)) {
      return { kind: 'enter', messages: [] }
    }
    const proposed = await next()
    if (proposed?.kind === 'reject' || signal?.aborted || !Array.isArray(proposed?.messages)) return proposed
    const decision = await (rt.projectScheduledStep?.(id, proposed, step, agent) ?? proposed)
    // A schedule gate may collapse a noise-only batch into a reject, which carries no
    // messages at all: it must pass through untouched, exactly like a reject from next().
    if (decision?.kind === 'reject' || step !== 1 || id === undefined) return decision
    const gated = deps.gateCoordinationStep(id, step, messages, decision)
    if (gated !== undefined) {
      if (gated.kind === 'enter' && Array.isArray(gated.messages) && gated.messages.length === 0
        && typeof rt.redriveInbox === 'function'
        && ((agent?.inbox?.nextTurn?.length ?? 0) > 0 || (agent?.inbox?.nextStep?.length ?? 0) > 0)) {
        const redrive = rt.redriveInbox
        void agent.whenIdle?.().then(() => { redrive(agent) }).catch(() => {})
      }
      return gated
    }
    if (!decision.messages.some(isWakingPreStepMessage) || (Array.isArray(messages) && !messages.some(isWakingPreStepMessage))) {
      return decision
    }
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.isClosed()) return decision
    const unreadNotes = collectUnreadNotesForSession(coordDb, id)
    if (unreadNotes.length === 0) return decision

    const already = collectAlreadyPresentNoteIdentities(
      agent,
      [...(Array.isArray(messages) ? messages : []), ...decision.messages],
      { sessionId: id, includePendingPreStep: false, neededKeys: collectNeededStrongKeys(unreadNotes) },
    )
    const toPrepend = []
    const attachedEntries = []
    const committedCandidates = []
    for (const { workId: noteWorkId, note } of unreadNotes) {
      const built = buildStoredNoteMessage(noteWorkId, note)
      if (built === undefined) continue
      if (isNoteAlreadyPresent(already, noteWorkId, note, built.key, built.exchangeId)) {
        if (isNoteCommitted(already, noteWorkId, note, built.key, built.exchangeId)) {
          committedCandidates.push({ workId: noteWorkId, note, key: built.key, exchangeId: built.exchangeId })
        }
        continue
      }
      markNoteSeenInSet(already, noteWorkId, note, built.key, built.exchangeId)
      toPrepend.push(built.message)
      attachedEntries.push({ workId: noteWorkId, seq: note.seq, ...(built.key !== undefined ? { key: built.key } : {}) })
    }
    if (committedCandidates.length > 0) {
      await ackCommittedNotesAfterPersist(id, agent, committedCandidates, {
        coordDb,
        dispatchLease: rt.teamWriteLease?.(),
        signal,
      })
    }
    if (signal?.aborted || toPrepend.length === 0) return decision
    pendingFallbackNoteAcks.set(id, { entries: attachedEntries })
    return {
      ...decision,
      messages: [...toPrepend, ...decision.messages],
    }
  }

  return {
    yieldToolTurn,
    foregroundNoteGeneration,
    scopedNoteTarget,
    currentNote,
    noteTargetsSession,
    isRetiredForegroundSessionForBot,
    findRetiredForegroundBot,
    noteBelongsToSession,
    isActiveNoteContainer,
    explicitSessionScopeForBot,
    explicitSessionScope,
    noteSeqKey,
    recordAppendedNativeNote,
    noteStrongKey,
    isLegacySyntheticSourceKey,
    sourceExplicitKey,
    collectNeededStrongKeys,
    explicitNoteTransportKey,
    syntheticNoteTransportKey,
    buildStoredNoteMessage,
    ownerBotIdsForSession,
    collectUnreadNotesForSession,
    isNoteMessageSource,
    collectUnreadNotesForSessionByKey,
    sourceMatchesStoredNote,
    invalidateSessionNoteEventCache,
    scanSessionNoteEvents,
    collectAlreadyPresentNoteIdentities,
    matchesNoteIdentitySets,
    matchesCachedCommitted,
    isNoteAlreadyPresent,
    isNoteCommitted,
    buildCommittedNoteIndex,
    committedIndexMatchesNote,
    eventsContainCommittedNote,
    readPersistedNoteEvidenceBounded,
    ackStoredNoteIfWritable,
    ackCommittedNotesAfterPersist,
    retireCommittedNoteCopiesAfterFlush,
    markNoteSeenInSet,
    appendStoredNotesToAgent,
    hasNoteWriteLease,
    activationTimeoutMs,
    flushTimeoutMs,
    activationCancelTimeoutMs,
    replayPendingNotesToAgent,
    drainPendingNotes,
    dispatchNote,
    moveSilentNotes,
    retireForegroundNotes,
    handlePreStep,
  }
}
