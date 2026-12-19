import { normalizeView, resolveViewInput } from '../../deep-view/core.js'
import { stripToolCallTags } from '../../shared/assistant-text.js'
import { compressedRelayPreview, parseReplies, presentedFiles, relayRange, stackReplies } from '../../shared/group-replies.js'
import { viaOf } from '../../shared/im-platforms.js'
import { openTurnAt } from '../btw.js'
import { HANDOFF_ACK, HISTORY_SCAN_PAGES, HISTORY_TIMEOUT_MS, REPLY_KIND, shouldHideSilentText, SOURCE_KIND } from '../constants.js'
import { clipHeadTail as packClipHeadTail, extractToolTrail, toolArgSummary as summarizeToolArg } from '../context-pack.js'
import { replaceFile, replaceFileSync } from '../files.js'
import { countMessageAttachments } from '../handoff-budget.js'
import { isRelayToolCall } from '../room-message.js'
import { isScheduleChangeNotice } from '../schedules.js'
import { serviceOf } from '../services.js'
import { clip, estimateTokens, reminderPrompts, textOf } from '../text.js'
import { pageThinkingMs } from '../thinking.js'
import { threadOfPart } from '../threads.js'
import { randomUUID } from 'node:crypto'
import { closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  EARLIER_PAGE,
  HANDOFF_READ_MS,
  INCOMPLETE_TAIL_RETRY_COOLDOWN_MS,
  INVALID_TAIL_ID_CHARS,
  LIST_LINE_MAX,
  PREVIEWABLE,
  RECENT_LINE_MAX,
  TAIL_DIR_LINK,
  TAIL_DIR_MODE,
  TAIL_DIR_OPEN_FLAGS,
  TAIL_FILE_MODE,
  TAIL_FILE_OPEN_FLAGS,
  TAIL_READ_DRIFT_REREADS,
  TOOL_ARG_KEYS,
  TOOL_TRAIL_MAX,
  TOOL_TRAIL_SKIP,
  TOOL_TRAIL_TOKENS,
  VERIFY_TAIL_RETRY_MS,
  WINDOWS_RESERVED_NAME,
  cleanTaskBrief,
  hasImageBlock,
  historyEntry,
  isBotReplyItem,
  isExpectedTailAbort,
  isHiddenBotInputSource,
  isMissingStatError,
  isNoFollowRejection,
  maxNumber,
  maxTurn,
  mergeTail,
  parseSavedTail,
  positiveTurn,
  previewText,
  readReply,
  replyText,
  sameNode,
  stripRelayHeader,
  toolLabel,
} from './helpers.js'

export function createPartsHistory({ rt, ps, deps = {} }) {
  const { ctx, state } = rt
  const {
    LIST_TOKENS,
    cappedTails,
    clock,
    deletingBots,
    fillingTails,
    incompleteRetryAt,
    incompleteTails,
    inheritedTails,
    pendingPresentedTail,
    pendingTailFlushes,
    pendingTailSnapshots,
    pendingTailTurns,
    pendingVerifyTails,
    staleLiveOverlays,
    staleRefreshPending,
    tailDir,
    tailWriteSeq,
    tailWrites,
    tails,
    verifiedTails,
  } = ps

  function partsOf(botId, roomId, segments, currentSessionId) {
    const room = rt.roomOf(roomId)
    if (botId === undefined) {
      if (room === undefined) return []
      const earlier = room.parts ?? []
      const parts = earlier.map((segment, index) => ({ ...segment, number: index + 1, startedAt: earlier[index - 1]?.endedAt ?? room.createdAt }))
      const current = rt.sessionOfRoom(room)
      if (current !== undefined) parts.push({ sessionId: current, number: parts.length + 1, startedAt: earlier.at(-1)?.endedAt ?? room.createdAt })
      return parts
    }
    const bot = rt.botOf(botId)
    if (bot === undefined) return []
    const earlier = (room ? room.segments?.[botId] : (segments ?? bot.segments)) ?? []
    const current = room ? room.sessions?.[botId] : (currentSessionId ?? rt.chatOf(botId))
    const parts = earlier.map((segment, index) => ({ ...segment, number: index + 1, startedAt: earlier[index - 1]?.endedAt ?? bot.createdAt }))
    if (current !== undefined) parts.push({ sessionId: current, number: parts.length + 1, startedAt: earlier.at(-1)?.endedAt ?? bot.createdAt })
    return parts
  }

  function partsOfTaskRecord(bot, task) {
    // A foreground turn moved into a background task keeps read_own_chat access to the
    // Bot's earlier parts frozen at handoff time, without shifting on later foreground rollovers.
    // Hydrate slim inherited refs against `bot.segments` so `note`/`fallback`/`noteFrom`
    // stay available to `read_own_chat({ part: N })` and overflow `earlierNote`.
    const bySession = new Map((bot.segments ?? []).filter(seg => seg?.sessionId).map(seg => [seg.sessionId, seg]))
    const currentId = typeof task.sessionId === 'string' && task.sessionId !== '' ? task.sessionId : undefined
    const seen = new Set(currentId ? [currentId] : [])
    const inherited = []
    for (const seg of Array.isArray(task.inheritedSegments) ? task.inheritedSegments : []) {
      const sid = typeof seg?.sessionId === 'string' && seg.sessionId !== '' ? seg.sessionId : undefined
      if (sid === undefined || seen.has(sid)) continue
      seen.add(sid)
      if (!bySession.has(sid)) {
        inherited.push(seg)
        continue
      }
      const base = bySession.get(sid)
      if (Number.isInteger(seg.throughSeq)) {
        // Bounded inherited refs (non-forked task_start) stay strictly capped at branch time
        // and never hydrate a closing handoff note written for post-branch foreground turns.
        inherited.push({
          ...seg,
          ...(seg.endedAt === undefined && base.endedAt !== undefined ? { endedAt: base.endedAt } : {}),
          throughSeq: seg.throughSeq,
        })
      } else {
        inherited.push({ ...base, ...seg })
      }
    }
    const ownSegments = []
    for (const seg of Array.isArray(task.segments) ? task.segments : []) {
      const sid = typeof seg?.sessionId === 'string' && seg.sessionId !== '' ? seg.sessionId : undefined
      if (sid === undefined || seen.has(sid)) continue
      seen.add(sid)
      ownSegments.push(seg)
    }
    const segments = [...inherited, ...ownSegments]
    const result = currentId !== undefined
      ? partsOf(bot.id, undefined, segments, currentId)
      : segments.map((segment, index) => ({ ...segment, number: index + 1, startedAt: segments[index - 1]?.endedAt ?? (task.startedAt ?? bot.createdAt) }))
    const tailSeg = segments.at(-1)
    if (task.startedAt !== undefined
      && (tailSeg === undefined
        || tailSeg.endedAt === undefined
        || (ownSegments.length === 0 && Number.isInteger(tailSeg.throughSeq)))
      && currentId !== undefined
      && result.at(-1)?.sessionId === currentId) {
      result.at(-1).startedAt = task.startedAt
    }
    if (task.endedAt !== undefined && currentId !== undefined && result.at(-1)?.sessionId === currentId) {
      result.at(-1).endedAt = task.endedAt
    }
    return result
  }

  function partsOfTask(botId, taskId) {
    const bot = botId === undefined ? undefined : rt.botOf(botId)
    if (bot === undefined || typeof taskId !== 'string' || taskId === '') return []
    const task = (bot.tasks ?? []).find(item => item?.id === taskId)
    return task === undefined ? [] : partsOfTaskRecord(bot, task)
  }

  function partsOfThread(botId, sessionId) {
    const bot = botId === undefined ? undefined : rt.botOf(botId)
    if (bot === undefined) return []
    const thread = sessionId === undefined ? undefined : threadOfPart(bot, sessionId)
    if (thread === undefined) return partsOf(bot.id)
    if (thread.thread === 'task') return partsOfTaskRecord(bot, bot.tasks[thread.index])
    return partsOf(bot.id, undefined, thread.segments, rt.chatOf(bot.id))
  }

  async function* partLines(sessionId, signal, { group = false, pages, read, throughSeq, trackExternal = false, sinceSeq, lookbackEvents = 200 } = {}) {
    // Read backwards, a Bot's answers come before the message they answer.
    const scan = read ?? {}
    const userText = entry => `${entry.via === undefined ? 'User' : `User (via ${entry.via})`}: ${entry.text}`
    const userAttachmentText = entry => `${entry.via === undefined ? 'User' : `User (via ${entry.via})`}: [attachment]`
    const bound = Number.isInteger(throughSeq) ? throughSeq : undefined
    if (bound !== undefined && bound < 0) {
      scan.complete = true
      scan.capped = false
      return
    }
    if (trackExternal !== true) {
      let answers = []
      for await (const event of rt.eventsBackwards(sessionId, signal, pages, scan, bound)) {
        if (bound !== undefined && Number.isInteger(event?.seq) && event.seq > bound) continue
        if ((event.type === 'user/message' && hasImageBlock(event.data?.message?.content ?? event.data?.content))
          || ((event.type === 'assistant/message' || event.type === 'tool/result') && hasImageBlock(event.data?.message?.content))) {
          scan.hasImages = true
        }
        const raw = historyEntry(event, group)
        const entry = raw === undefined || !group ? raw : { ...raw, text: rt.redactGroupVault?.(sessionId, raw.text) ?? raw.text }
        if (entry === undefined) continue
        if (entry.answer) {
          answers.push({ text: `You: ${entry.text}`, time: event.time, seq: event.seq, who: 'you' })
          continue
        }
        const kept = entry.keepAnswers ? answers : []
        answers = []
        yield* kept
        const attachments = event.type === 'user/message' ? countMessageAttachments([{ content: event.data?.content }]) : 0
        if (entry.text !== '') {
          yield {
            text: entry.who === 'user' ? userText(entry) : entry.text,
            time: event.time,
            seq: event.seq,
            who: entry.who,
            ...(attachments > 0 ? { attachments } : {}),
          }
        } else if (attachments > 0 && entry.who === 'user' && event.data?.source?.kind === 'user') {
          yield { text: userAttachmentText(entry), time: event.time, seq: event.seq, who: 'user', attachments }
        }
      }
      // If paging stopped at the page cap before reaching the initiating user message
      // (for instance a long tool turn hit the cap), flush the real replies already read
      // instead of dropping them, while never leaking a bare HANDOFF_ACK.
      if (answers.length > 0 && scan.capped === true && scan.complete !== true) {
        for (const item of answers) {
          if (item.text !== `You: ${HANDOFF_ACK}`) yield item
        }
      }
      return
    }

    const sinceBound = Number.isInteger(sinceSeq) ? sinceSeq : undefined
    const maxLookback = Number.isInteger(lookbackEvents) && lookbackEvents > 0 ? lookbackEvents : 200
    let answers = []
    let pendingTail = []
    let pendingUsers = []
    let pastSince = 0
    let lookbackExceeded = false
    const hasBuffered = () => pendingUsers.length > 0 || pendingTail.length > 0 || answers.length > 0
    const markExternal = items => items.map(item => (item.external === true ? item : { ...item, external: true }))
    // Flush a turn cluster: consecutive user prompts together with their direct
    // assistant replies and any follow-up `who: 'bot'` relay/reminder turns before
    // the next user turn. If any prompt in the cluster came from an external channel
    // (`im:` or `api:`) or a bounded lookback/page cap truncated before proving no
    // external prompt opened the cluster, tag replies and relays external while
    // keeping verified owner lines.
    function* flushCluster(forceExternal = false) {
      if (pendingUsers.length === 0) return
      const tainted = forceExternal || pendingUsers.some(item => item.external)
      if (pendingTail.length > 0) {
        yield* (tainted ? markExternal(pendingTail) : pendingTail)
      }
      if (answers.length > 0) {
        yield* (tainted ? markExternal(answers) : answers)
      }
      for (const item of pendingUsers) {
        if (item.line !== undefined) yield item.line
      }
      answers = []
      pendingTail = []
      pendingUsers = []
    }
    for await (const event of rt.eventsBackwards(sessionId, signal, pages, scan, bound)) {
      if (bound !== undefined && Number.isInteger(event?.seq) && event.seq > bound) continue
      const atOrBeforeSince = sinceBound !== undefined && Number.isInteger(event?.seq) && event.seq <= sinceBound
      if (atOrBeforeSince) {
        if (!hasBuffered()) break
        pastSince += 1
        if (pastSince > maxLookback) {
          lookbackExceeded = true
          break
        }
      }
      if ((event.type === 'user/message' && hasImageBlock(event.data?.message?.content ?? event.data?.content))
        || ((event.type === 'assistant/message' || event.type === 'tool/result') && hasImageBlock(event.data?.message?.content))) {
        scan.hasImages = true
      }
      const raw = historyEntry(event, group)
      const entry = raw === undefined || !group ? raw : { ...raw, text: rt.redactGroupVault?.(sessionId, raw.text) ?? raw.text }
      if (entry === undefined) continue
      if (entry.answer) {
        if (pendingUsers.length > 0) {
          yield* flushCluster()
          if (atOrBeforeSince) break
        }
        answers.push({ text: `You: ${entry.text}`, time: event.time, seq: event.seq, who: 'you' })
        continue
      }
      const rpcId = typeof event.data?.source?.rpcId === 'string' ? event.data.source.rpcId : ''
      const externalUser = entry.who === 'user' && (rpcId.startsWith('im:') || rpcId.startsWith('api:'))
      const externalRelay = entry.who === 'bot' && event.data?.source?.imOrigin !== undefined
      const external = externalUser || externalRelay
      const attachments = event.type === 'user/message' ? countMessageAttachments([{ content: event.data?.content }]) : 0
      const line = entry.text !== ''
        ? {
            text: entry.who === 'user' ? userText(entry) : entry.text,
            time: event.time,
            seq: event.seq,
            who: entry.who,
            ...(external ? { external: true } : {}),
            ...(attachments > 0 ? { attachments } : {}),
          }
        : (attachments > 0 && entry.who === 'user' && event.data?.source?.kind === 'user'
            ? { text: userAttachmentText(entry), time: event.time, seq: event.seq, who: 'user', ...(external ? { external: true } : {}), attachments }
            : undefined)
      if (entry.who === 'user' && entry.keepAnswers) {
        pendingUsers.push({ external: externalUser, keepAnswers: true, line })
        continue
      }
      if (pendingUsers.length > 0) {
        yield* flushCluster()
        if (atOrBeforeSince) break
      }
      if (entry.who === 'bot' && entry.keepAnswers) {
        if (externalRelay) {
          pendingTail = markExternal(pendingTail)
          pendingTail.push(...markExternal(answers))
        } else {
          pendingTail.push(...answers)
        }
        answers = []
        if (line !== undefined) pendingTail.push(line)
        if (pendingTail.length >= maxLookback) {
          yield* markExternal(pendingTail)
          pendingTail = []
          if (atOrBeforeSince) break
        }
        continue
      }
      if (pendingTail.length > 0) {
        yield* pendingTail
        pendingTail = []
        if (atOrBeforeSince) break
      }
      const kept = entry.keepAnswers ? (external ? markExternal(answers) : answers) : []
      answers = []
      yield* kept
      if (line !== undefined) yield line
      if (atOrBeforeSince) break
    }
    const failClosed = lookbackExceeded || (scan.capped === true && scan.complete !== true)
    if (pendingUsers.length > 0) yield* flushCluster(failClosed)
    if (pendingTail.length > 0) yield* (failClosed ? markExternal(pendingTail) : pendingTail)
    if (answers.length > 0 && failClosed) {
      for (const item of answers) {
        if (item.text !== `You: ${HANDOFF_ACK}`) yield { ...item, external: true }
      }
    }
  }

  const redactText = text => (typeof rt.redactSecrets === 'function' ? rt.redactSecrets(String(text ?? '')) : String(text ?? ''))

  const toolArgSummary = (rawArgs, redact) => summarizeToolArg(rawArgs, { redact, argKeys: TOOL_ARG_KEYS })

  function recentToolActivity(sessionId, { maxCalls = TOOL_TRAIL_MAX, maxTokens = TOOL_TRAIL_TOKENS, pages = 4 } = {}) {
    return extractToolTrail(rt.eventsBackwards(sessionId, AbortSignal.timeout(HANDOFF_READ_MS), pages), {
      maxCalls,
      maxTokens,
      skipNames: TOOL_TRAIL_SKIP,
      argKeys: TOOL_ARG_KEYS,
      redact: rt.groupVaultMask?.(sessionId) ?? redactText,
      clock,
      estimateTokens,
    })
  }

  async function handoffLines(sessionId, { budget, group, number, activeTurn = false }) {
    let initiating
    let idleReplyCollected = false
    let idleExchangePaired = false
    const trailing = []
    const olderRecent = []
    const earlier = []
    let used = 0
    let full = false
    let clipped = false
    let listed = 0
    let unlisted = 0
    let complete = true
    const read = {}
    const stamp = line => (group ? `[${clock(line.time)}]` : `[part ${number} #${line.seq} · ${clock(line.time)}]`)
    const recentClipHint = line => (group ? 'the full text is in the saved record' : `read_own_chat around "part ${number} #${line.seq}" shows all of it`)
    try {
      for await (const line of partLines(sessionId, AbortSignal.timeout(HANDOFF_READ_MS), { group, pages: HISTORY_SCAN_PAGES, read })) {
        if (activeTurn && initiating === undefined) {
          if (line.who === 'you') {
            const text = packClipHeadTail(line.text, RECENT_LINE_MAX, recentClipHint(line))
            if (text !== line.text) clipped = true
            const cost = estimateTokens(text)
            if (!full && (trailing.length === 0 || used + cost <= budget)) {
              trailing.push(`${stamp(line)} ${text}`)
              used += cost
            } else {
              full = true
            }
            continue
          }
          // Preserve the active turn's initiating input in `currentTurn` (bounded
          // only by RECENT_LINE_MAX so giant admitted pastes can still recover from
          // overflow via read_own_chat, while never demoting it to earlier/400 chars
          // or letting applyHandoffBudget evict it behind interim assistant output).
          const text = packClipHeadTail(line.text, RECENT_LINE_MAX, recentClipHint(line))
          if (text !== line.text) clipped = true
          initiating = `${stamp(line)} ${text}`
          used += estimateTokens(text)
          continue
        }
        // For an idle handoff whose newest line is a completed reply, keep scanning past
        // any over-budget intermediate assistant lines in the same turn so its initiating
        // request stays paired before enforcing the source scan budget on older turns.
        if (!activeTurn && idleReplyCollected && !idleExchangePaired) {
          if (line.who === 'you') {
            const text = packClipHeadTail(line.text, RECENT_LINE_MAX, recentClipHint(line))
            if (text !== line.text) clipped = true
            const cost = estimateTokens(text)
            if (!full && used + cost <= budget) {
              olderRecent.push(`${stamp(line)} ${text}`)
              used += cost
            } else {
              full = true
            }
            continue
          }
          const text = packClipHeadTail(line.text, RECENT_LINE_MAX, recentClipHint(line))
          if (text !== line.text) clipped = true
          olderRecent.push(`${stamp(line)} ${text}`)
          used += estimateTokens(text)
          idleExchangePaired = true
          continue
        }
        if (!full) {
          const text = packClipHeadTail(line.text, RECENT_LINE_MAX, recentClipHint(line))
          if (text !== line.text) clipped = true
          const cost = estimateTokens(text)
          if ((!activeTurn && olderRecent.length === 0) || used + cost <= budget) {
            olderRecent.push(`${stamp(line)} ${text}`)
            used += cost
            if (!activeTurn && olderRecent.length === 1 && line.who === 'you') idleReplyCollected = true
            continue
          }
          full = true
        }
        if (group) break
        if (line.who === 'you') continue
        const text = clip(line.text, LIST_LINE_MAX, `read_own_chat around "part ${number} #${line.seq}" shows all of it`)
        const cost = estimateTokens(text)
        if (unlisted > 0 || listed + cost > LIST_TOKENS) {
          unlisted += 1
          continue
        }
        earlier.push(`${stamp(line)} ${text}`)
        listed += cost
      }
    } catch (error) {
      // The latest messages matter most; what could not be read is only noted.
      if (initiating === undefined && trailing.length === 0 && olderRecent.length === 0) throw error
      complete = false
      rt.warn('ds-bot: reading %s for its handoff stopped early: %s', sessionId, error)
    }
    const tools = await recentToolActivity(sessionId, { maxTokens: Math.min(TOOL_TRAIL_TOKENS, Math.max(0, Math.floor(budget / 4))) })
    // `whole`: every message of the part is in `recent` without clipping or drops.
    complete &&= read.complete === true
    const trailingChrono = trailing.reverse()
    const olderChrono = olderRecent.reverse()
    const recent = initiating !== undefined ? [...olderChrono, initiating, ...trailingChrono] : [...olderChrono, ...trailingChrono]
    const currentTurn = initiating !== undefined ? [initiating] : (recent.length > 0 ? [recent.at(-1)] : [])
    const olderBeforeTurn = initiating !== undefined ? olderChrono : recent.slice(0, -1)
    const afterCurrentTurn = initiating !== undefined ? trailingChrono : []
    return {
      recent,
      earlier: earlier.reverse(),
      tools,
      unlisted,
      complete,
      whole: complete && !full && !clipped,
      hasImages: read.hasImages === true,
      currentTurn,
      olderRecent: olderBeforeTurn,
      trailingRecent: afterCurrentTurn,
    }
  }

  function scanTurnBoundaries(events, seedTurn) {
    const humanBoundary = new Map()
    const hiddenBotInputTurns = new Set()
    let scanTurn = seedTurn
    let pendingHumanIdx
    let pendingHiddenBot = false
    for (const [eventIndex, event] of events.entries()) {
      if (event.type === 'turn/start' && typeof event.data?.turn === 'number' && Number.isInteger(event.data.turn)) {
        scanTurn = event.data.turn
        if (pendingHiddenBot) hiddenBotInputTurns.add(scanTurn)
        if (pendingHumanIdx !== undefined) {
          if (!humanBoundary.has(scanTurn)) humanBoundary.set(scanTurn, pendingHumanIdx)
          pendingHumanIdx = undefined
        }
        pendingHiddenBot = false
      } else if (event.type === 'turn/end') {
        scanTurn = undefined
        pendingHumanIdx = undefined
        pendingHiddenBot = false
      } else if (event.type === 'user/message') {
        const src = event.data?.source
        const eventTurn = typeof event.data?.turn === 'number' && Number.isInteger(event.data.turn) ? event.data.turn : scanTurn
        if (isHiddenBotInputSource(src)) {
          if (eventTurn !== undefined) hiddenBotInputTurns.add(eventTurn)
          else pendingHiddenBot = true
        }
        if (src?.kind === 'user' || src?.kind === REPLY_KIND) {
          if (eventTurn !== undefined) {
            if (!humanBoundary.has(eventTurn)) humanBoundary.set(eventTurn, eventIndex)
          } else if (pendingHumanIdx === undefined) pendingHumanIdx = eventIndex
        }
      }
    }
    return { humanBoundary, hiddenBotInputTurns }
  }

  function projectToolCardCall(partId, event, { viewSnapshots, isHidden, stamp, items, turn, eventIndex }) {
    const named = event.data?.name
    if (named !== 'show_view' && named !== 'ask_user') return
    let args = event.data?.arguments
    if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = undefined } }
    args = rt.redactGroupVault?.(partId, args) ?? args
    const callId = event.data?.callId ?? null
    const closed = callId === null ? undefined : rt.own(rt.own(state.closedCards, partId), callId)
    if (named === 'ask_user') {
      if (closed !== undefined) {
        items.push({
          kind: 'closed',
          closed,
          question: {
            question: String(args?.question ?? ''),
            ...(args?.detail ? { detail: String(args.detail) } : {}),
            options: Array.isArray(args?.options) ? args.options : [],
            multiSelect: args?.multiSelect === true,
          },
          callId,
          time: event.time,
        })
      }
      return
    }
    const savedResolved = callId === null ? undefined : rt.own(rt.own(state.resolvedViews, partId), callId)
    const resolved = savedResolved !== undefined
      ? { shown: savedResolved }
      : resolveViewInput(args?.title, args?.view, typeof args?.view_id === 'string' && args?.base_revision !== undefined ? viewSnapshots.get(args.view_id.trim()) : undefined)
    const shown = resolved.error === undefined ? resolved.shown : { error: resolved.error }
    const view = resolved.error === undefined ? resolved.shown.view : normalizeView(args?.view)
    if (resolved.error === undefined && typeof args?.view_id === 'string' && args.view_id.trim() !== '') {
      const vid = args.view_id.trim()
      const prevSnap = viewSnapshots.get(vid)
      viewSnapshots.set(vid, { ...resolved.shown, revision: (prevSnap?.revision ?? 0) + 1, ...(resolved.source !== undefined ? { source: resolved.source } : {}) })
    }
    const pendingView = callId === null ? undefined : rt.own(state.views, partId)
    const pendingHasSeq = typeof pendingView?.callSeq === 'number' && Number.isInteger(pendingView.callSeq)
    const isPendingView = pendingView !== undefined
      && (pendingView.callSessionId ?? partId) === partId
      && pendingView.callId === callId
      && pendingHasSeq
      && event.seq === pendingView.callSeq
    const seqMap = callId === null ? undefined : rt.own(state.closedCardSeqs, partId)
    const exactClosed = seqMap !== undefined && typeof event.seq === 'number' && Number.isInteger(event.seq)
      ? rt.own(seqMap, `${callId}@${event.seq}`)
      : undefined
    const hasSeqClosedForCall = seqMap !== undefined && Object.keys(seqMap).some(key => key.startsWith(`${callId}@`))
    const legacyPendingSameCall = pendingView !== undefined
      && (pendingView.callSessionId ?? partId) === partId
      && pendingView.callId === callId
      && !pendingHasSeq
    const closedView = exactClosed !== undefined
      ? exactClosed
      : (hasSeqClosedForCall || legacyPendingSameCall ? undefined : closed)
    if (isPendingView) {
      if (!isHidden(event.data?.turn ?? turn, eventIndex)) {
        stamp(event, { kind: 'view', id: pendingView.id, title: pendingView.title, view: pendingView.view, callId, pending: true, time: event.time })
      }
    } else if (shown.error === undefined && !shown.interactive && args?.await_reply !== true) {
      if (!isHidden(event.data?.turn ?? turn, eventIndex)) items.push({ kind: 'view', title: shown.title, view, callId, time: event.time })
    } else if (shown.error === undefined && closedView !== undefined) {
      items.push({ kind: 'closed', closed: closedView, title: shown.title, view, callId, time: event.time })
    }
  }

  function projectRelayToolResult(partId, event, { relayCalls, safeText, fileMetadata, items, turn }) {
    const message = event.data?.message
    if (!relayCalls.has(message?.toolCallId)) return
    const text = textOf(message?.content)
    const range = relayRange(text)
    const room = range === undefined ? undefined : rt.roomOf(partId) ?? rt.roomOf(rt.pastOwners.get(partId)?.roomId)
    const preview = compressedRelayPreview(text)
    const replies = range === undefined
      ? (preview === undefined ? null : rt.groupRelayReplies(partId, preview)) ?? parseReplies(text).replies
      : room === undefined ? [] : rt.groupRows(room.id, range.from, range.to, range.anchor)
    const callId = typeof message?.toolCallId === 'string' && message.toolCallId !== '' ? message.toolCallId : undefined
    for (const { reply, index, texts, roomSeqs, files, time, duration, claims, changes, mentionRefsByText, mentionTimesByText } of stackReplies(replies)) {
      const item = { time: time ?? reply.time ?? event.time }
      if (turn !== undefined) item.turn = turn
      if (reply.kind === 'user') {
        items.push({ kind: 'user', text: safeText(reply.text), ...(reply.mentionRefs === undefined ? {} : { mentionRefs: reply.mentionRefs }), ...(reply.via ? { via: reply.via } : {}), ...item })
      } else if (reply.kind === undefined) {
        const messageId = Number.isInteger(reply.roomSeq) ? `line:${reply.roomSeq}` : undefined
        const messageIds = roomSeqs.length > 1 ? roomSeqs.map(seq => `line:${seq}`) : undefined
        items.push({
          kind: 'post',
          botId: reply.botId ?? null,
          name: reply.name ?? null,
          texts: texts.map(safeText),
          ...(mentionTimesByText.length > 1 ? { mentionTimesByText } : {}),
          ...(mentionRefsByText === undefined ? {} : { mentionRefsByText }),
          ...(files.length > 0 ? { presented: files.map(fileMetadata) } : {}),
          ...(claims === undefined ? {} : { claims }),
          ...(changes === undefined ? {} : { changes }),
          ...(messageId !== undefined ? { messageId } : {}),
          ...(messageIds !== undefined ? { messageIds } : {}),
          ...(callId !== undefined ? { callId, relayIndex: index } : {}),
          ...item,
          ...(duration === undefined ? {} : { duration }),
        })
      } else {
        items.push({ kind: 'relay', reply, ...item })
      }
    }
  }

  function projectUserDisplayEvent(partId, event, { options, safeText, fileMetadata, stamp }) {
    const source = event.data?.source
    if (source?.kind === 'user') {
      const content = Array.isArray(event.data.content) ? event.data.content : []
      const imageRefs = content.filter(block => block?.type === 'image' && block.attachment !== undefined)
        .map(({ attachment }) => fileMetadata({ attachmentId: attachment.attachmentId, mime: attachment.mediaType ?? attachment.mime ?? attachment.mimeType, name: attachment.name }))
      const fileRefs = content.filter(block => block?.type === 'file' && block.attachment !== undefined)
        .map(({ attachment }) => fileMetadata({ attachmentId: attachment.attachmentId, name: attachment.name, bytes: attachment.bytes }))
      const images = content.filter(block => block?.type === 'image').length
      const via = viaOf(source)
      const requestId = typeof source.rpcId === 'string' ? source.rpcId.trim() : ''
      const mentionRefs = rt.sessionMentionRefs?.(partId, event.seq)
      const raw = textOf(content)
      const text = safeText(raw)
      stamp(event, { kind: 'user', text, ...(mentionRefs === undefined || text !== raw ? {} : { mentionRefs }), ...(images > 0 ? { images } : {}), ...(imageRefs.length > 0 ? { imageRefs } : {}), ...(fileRefs.length > 0 ? { fileRefs } : {}), ...(via ? { via } : requestId !== '' ? { requestId } : {}), time: event.time })
      return
    }
    if (source?.kind === REPLY_KIND) {
      const text = textOf(event.data.content)
      const reply = readReply(text)
      if (reply?.questions !== undefined) stamp(event, { kind: 'answer', questions: reply.questions, answers: reply.answers, time: event.time })
      else if (reply?.handoff !== undefined) stamp(event, { kind: 'answer', text: replyText(text), handoff: reply.handoff, time: event.time })
      else if (reply?.views !== undefined) stamp(event, { kind: 'answer', text: replyText(text), views: reply.views, answers: reply.answers, time: event.time })
      return
    }
    if (source?.kind === SOURCE_KIND && source.role === 'post') {
      if (source.resumedPause === true || source.failed !== undefined || source.resumed === true || source.stopped === true || source.done === true) return
      const content = Array.isArray(event.data.content) ? event.data.content : []
      const file = source.length === undefined ? undefined : content.find(block => block?.type === 'file')?.attachment
      const presented = presentedFiles(source.presented).map(fileMetadata)
      const mentionRefs = rt.sessionMentionRefs?.(partId, event.seq)
      stamp(event, {
        kind: 'post',
        botId: source.senderSessionId ?? null,
        name: source.senderName ?? null,
        ...(typeof source.exchangeId === 'string' && source.exchangeId !== '' ? { messageId: `post:${source.exchangeId}` } : {}),
        ...(source.claims === undefined ? {} : { claims: source.claims }),
        ...(source.changes === undefined ? {} : { changes: source.changes }),
        text: safeText(textOf(content).replace(/^\[Group post from (?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')),
        ...(mentionRefs === undefined ? {} : { mentionRefs }),
        ...(file ? {
          file,
          length: source.length,
          ...(Number.isFinite(source.displayLength) ? { displayLength: source.displayLength } : {}),
          ...(source.wholePostMentionRefs === undefined ? {} : { wholePostMentionRefs: source.wholePostMentionRefs }),
        } : {}),
        ...(presented.length > 0 ? { presented } : {}),
        time: event.time,
      })
      return
    }
    if (options.taskView === true && source?.kind === SOURCE_KIND && source.role === 'task') {
      const brief = safeText(cleanTaskBrief(textOf(event.data.content)))
      if (brief !== '') stamp(event, { kind: 'task-brief', text: brief, time: event.time })
      return
    }
    if (options.taskView === true && source?.kind === SOURCE_KIND && source.role === 'task-followup') {
      const body = safeText(stripRelayHeader(textOf(event.data.content)))
      if (body !== '') stamp(event, { kind: 'user', text: body, time: event.time })
      return
    }
    if (options.taskView === true && source?.kind === SOURCE_KIND && source.role === 'request') {
      const body = safeText(stripRelayHeader(textOf(event.data.content)))
      if (body !== '') stamp(event, { kind: 'task-brief', name: source.senderName ?? null, text: body, time: event.time })
      return
    }
    if (source?.kind === SOURCE_KIND && source.handoff !== true && source.deferred !== true && source.silent !== true && ['request', 'reply', 'report', 'stopped', 'ask_back', 'answer'].includes(source.role)) {
      stamp(event, { kind: 'event', role: source.role, botId: source.senderSessionId ?? null, name: source.senderName ?? null, roomId: source.roomId ?? null, time: event.time })
      return
    }
    if (source?.kind === 'schedule' && !isScheduleChangeNotice({ source, content: event.data.content })) {
      const text = textOf(rt.projectScheduleContent(partId, event.data.content))
      const prompts = reminderPrompts(text)
      stamp(event, {
        kind: 'event',
        role: 'schedule',
        text: text === '[hidden until vault unlocks]' ? text : prompts.join(' · ').slice(0, 120),
        time: event.time,
      })
    }
  }

  function attachPresentedFilesToItems(partId, items, presented, strippedTurns) {
    for (const entry of presented) {
      const mapped = entry.files.map(file => ({ name: String(file.path).split(/[\\/]/).pop() || 'file', sessionId: partId, seq: entry.seq, index: file.index }))
      const owner = [...items].reverse().find(item => item.turn === entry.turn && (item.kind === 'bot' || item.kind === 'post'))
      if (owner !== undefined) {
        owner.files = [...(owner.files ?? []), ...mapped]
        continue
      }
      if (!strippedTurns.has(entry.turn)) continue
      const row = {
        kind: 'bot',
        text: '',
        ...(Number.isInteger(entry.seq) ? { seq: entry.seq } : {}),
        ...(entry.turn !== undefined ? { turn: entry.turn } : {}),
        time: entry.time,
        files: mapped,
      }
      const at = Number.isInteger(entry.seq) ? items.findIndex(item => Number.isInteger(item.seq) && item.seq > entry.seq) : -1
      if (at >= 0) items.splice(at, 0, row)
      else items.push(row)
    }
  }

  function displayItems(partId, events, session, seedTurn, options = {}) {
    if (!Array.isArray(events) || events.length === 0) return []
    if (events.length === 1) {
      const ev = events[0]
      const et = ev?.type
      if (
        et !== 'user/message'
        && et !== 'assistant/message'
        && !(et === 'tool/call' && (ev.data?.name === 'show_view' || ev.data?.name === 'ask_user'))
        && !(et === 'deliverables/presented' && options.deliverables === true)
      ) return []
    }
    const fileMetadata = file => rt.projectGroupFile?.(partId, file) ?? file
    const safeText = text => rt.redactGroupVault?.(partId, text) ?? text
    const hidden = options.taskView === true ? new Set() : new Set(state.exchangeTurns[partId] ?? [])
    const presented = []
    const strippedTurns = new Set()
    const relayCalls = new Set()
    const viewSnapshots = new Map()
    const items = []
    let turn = seedTurn ?? openTurnAt(ctx.get?.('sessionProjections'), session, events[0]?.seq)
      ?? (events.length === 1 && typeof events[0]?.data?.turn === 'number' && Number.isInteger(events[0].data.turn) ? events[0].data.turn : undefined)
    const { humanBoundary, hiddenBotInputTurns } = options.taskView === true || events.length <= 1
      ? { humanBoundary: new Map(), hiddenBotInputTurns: new Set() }
      : scanTurnBoundaries(events, turn)
    const isBotRelayTrigger = (src) => src?.kind === SOURCE_KIND && src.audience !== 'user' && src.silent !== true && src.handoff !== true
      && ['reply', 'report', 'task-report', 'ask_back', 'request', 'answer'].includes(src.role)
    const isClassicSession = options.classic === true
      || (Array.isArray(state.agents) && state.agents.some(a => Array.isArray(a?.sessions) && a.sessions.includes(partId)))
    const filterSilent = options.taskView !== true && !isClassicSession
    const live = !filterSilent ? undefined : rt.live?.get(partId)
    const isLiveUserTurn = (eventTurn) => live !== undefined && live.userInput === true
      && (live.turn === undefined || eventTurn === undefined || eventTurn === live.turn)
    const isHidden = (eventTurn, eventIndex) => {
      const boundary = eventTurn === undefined ? undefined : humanBoundary.get(eventTurn)
      const mixed = boundary !== undefined && hiddenBotInputTurns.has(eventTurn)
      if (boundary !== undefined && Number.isInteger(eventIndex) && eventIndex >= boundary) return false
      if (mixed) return true
      return hidden.has(eventTurn) && !isLiveUserTurn(eventTurn)
    }
    const liveBotTriggered = live !== undefined && live.userInput !== true && isBotRelayTrigger(live.info)
    let sawTurnBoundary = false
    let turnKind
    const stamp = (event, item) => {
      if (typeof event.seq === 'number' && Number.isInteger(event.seq)) item.seq = event.seq
      if (turn !== undefined) item.turn = turn
      items.push(item)
    }
    for (const [eventIndex, event] of events.entries()) {
      if (event.type === 'turn/start') {
        if (typeof event.data?.turn === 'number' && Number.isInteger(event.data.turn)) turn = event.data.turn
        sawTurnBoundary = true
        turnKind = undefined
        continue
      }
      if (event.type === 'deliverables/presented') {
        const files = Array.isArray(event.data?.files) ? event.data.files.flatMap((file, index) => (
          typeof file?.path === 'string' && file.path.trim() !== '' ? [{ ...fileMetadata(file), index }] : []
        )) : []
        const deliveryTurn = event.data?.turn ?? turn
        if (files.length > 0 && !isHidden(deliveryTurn, eventIndex)) {
          if (options.deliverables === true) stamp(event, { kind: 'deliverables', sessionId: partId, time: event.time, files })
          else presented.push({ turn: deliveryTurn, seq: event.seq, time: event.time, files })
        }
        continue
      }
      if (event.type === 'assistant/message') {
        const eventTurn = event.data?.turn ?? turn
        if (isHidden(eventTurn, eventIndex)) continue
        const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
        const isLiveBotTurn = !sawTurnBoundary && liveBotTriggered
          && (live.turn === undefined || eventTurn === undefined || eventTurn === live.turn)
        const botTriggered = filterSilent && (turnKind === 'bot' || isLiveBotTurn)
        const step = typeof event.data?.step === 'number' && Number.isInteger(event.data.step) ? event.data.step : undefined
        const refs = rt.assistantMentionRefs?.(partId, event.seq)
        const texts = content.filter(block => block?.type === 'text' && typeof block.text === 'string')
          .map(block => stripToolCallTags(safeText(block.text))).filter(text => text.trim() !== '')
        for (const [index, text] of texts.entries()) {
          if (filterSilent && shouldHideSilentText(text, botTriggered)) {
            strippedTurns.add(eventTurn)
            continue
          }
          stamp(event, { kind: 'bot', text, time: event.time, ...(refs === undefined ? {} : { mentionRefs: refs[index] }), ...(step !== undefined ? { step } : {}) })
        }
        continue
      }
      if (event.type === 'tool/call') {
        if (isRelayToolCall(event)) relayCalls.add(event.data?.callId)
        projectToolCardCall(partId, event, { viewSnapshots, isHidden, stamp, items, turn, eventIndex })
        continue
      }
      if (event.type === 'tool/result') {
        projectRelayToolResult(partId, event, { relayCalls, safeText, fileMetadata, items, turn })
        continue
      }
      if (event.type !== 'user/message') continue
      const source = event.data?.source
      if (options.taskView !== true) {
        if (source?.kind === 'user' || source?.kind === REPLY_KIND || (source?.kind === SOURCE_KIND && source.role === 'continue')) {
          sawTurnBoundary = true
          turnKind = 'user'
        } else if (turnKind === undefined && isBotRelayTrigger(source)) {
          sawTurnBoundary = true
          turnKind = 'bot'
        }
      }
      projectUserDisplayEvent(partId, event, { options, safeText, fileMetadata, stamp })
    }
    attachPresentedFilesToItems(partId, items, presented, strippedTurns)
    return items
  }

  async function turnBefore(sessionId, beforeSeq, signal) {
    while (Number.isInteger(beforeSeq)) {
      const page = await ctx.sessionController.page({
        address: { kind: 'session', sessionId },
        beforeSeq,
        maxMessages: EARLIER_PAGE,
      }, signal)
      const start = page.records.findLast(record => record.event.type === 'turn/start')
      if (start !== undefined) return start.event.data?.turn
      const next = page.records[0]?.event?.seq
      if (!page.hasMore || next >= beforeSeq) return undefined
      beforeSeq = next
    }
    return undefined
  }

  async function partPage(parts, index, cursor, steps = false, options = {}) {
    const part = parts[index]
    const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
    // An archived earlier part may have no live agent left; its stored events
    // still page fine, so resolve failure only drops the live-session cap.
    const agent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(part.sessionId).catch(() => undefined)
    const liveSeq = agent?.session?.seq
    const liveThroughSeq = typeof liveSeq === 'number' && Number.isInteger(liveSeq) && liveSeq >= 0
      ? liveSeq - 1
      : undefined
    const boundThroughSeq = Number.isInteger(part.throughSeq) ? part.throughSeq : undefined
    const throughSeq = liveThroughSeq !== undefined && boundThroughSeq !== undefined
      ? Math.min(liveThroughSeq, boundThroughSeq)
      : (boundThroughSeq ?? liveThroughSeq)
    if (boundThroughSeq !== undefined && boundThroughSeq < 0) {
      return { items: [], cursor: index > 0 ? { part: index - 1 } : null }
    }
    const page = await ctx.sessionController.page({
      address: { kind: 'session', sessionId: part.sessionId },
      ...(throughSeq !== undefined ? { throughSeq } : {}),
      ...(Number.isInteger(cursor?.beforeSeq) ? { beforeSeq: cursor.beforeSeq } : {}),
      maxMessages: EARLIER_PAGE,
    }, signal)
    const rawEvents = page.records.map(record => record.event)
      .filter(event => boundThroughSeq === undefined || !Number.isInteger(event?.seq) || event.seq <= boundThroughSeq)
    const minSeq = Number.isInteger(options.minSeq) && options.minSeq > 0 ? options.minSeq : undefined
    const events = minSeq === undefined
      ? rawEvents
      : rawEvents.filter(event => !Number.isInteger(event?.seq) || event.seq >= minSeq)
    const hitFloor = minSeq !== undefined && (rawEvents.length === 0 || (Number.isInteger(rawEvents[0]?.seq) && rawEvents[0].seq <= minSeq))
    const seedTurn = agent === undefined ? await turnBefore(part.sessionId, events[0]?.seq, signal) : undefined
    const items = displayItems(part.sessionId, events, agent?.session, seedTurn, options)
    if (options.taskView === true) {
      for (const item of items) {
        if (item.sessionId === undefined) item.sessionId = part.sessionId
      }
    } else if (index < parts.length - 1) {
      for (const item of items) {
        if (item.sessionId === undefined && (item.kind === 'bot' || item.kind === 'post'
          || item.view !== undefined || item.views !== undefined
          || (item.kind === 'user' && (item.imageRefs !== undefined || item.fileRefs !== undefined)))) {
          item.sessionId = part.sessionId
        }
      }
    }
    const more = !hitFloor && page.hasMore && events.length > 0
    if (steps === true) await applySteps(items, events, part.sessionId, options)
    // The line above a part's first message marks where it began. Skip a bare divider
    // for a single-page part that has no visible items or aside cards of its own.
    const hasPartRows = items.length > 0 || options.hasBtw === true || Number.isInteger(cursor?.beforeSeq)
    if (!more && index > 0 && hasPartRows) items.unshift({ kind: 'divider', time: part.startedAt })
    return { items, cursor: more ? { part: index, beforeSeq: events[0].seq } : index > 0 ? { part: index - 1 } : null }
  }

  async function earlierPage(sessionId, cursor, deliverables = false) {
    const past = rt.pastOwners.get(sessionId)
    // A group's own Session is its own chain of parts like a Bot's own chat: its
    // current Session and every earlier `room.parts` page the same "Load earlier".
    const roomId = rt.roomOwners?.get(sessionId) ?? (past?.botId === undefined ? past?.roomId : undefined)
    const botId = roomId === undefined ? rt.chatOwners.get(sessionId) ?? (past?.roomId === undefined ? past?.botId : undefined) : undefined
    const parts = roomId === undefined ? (botId === undefined ? [] : partsOfThread(botId, sessionId)) : partsOf(undefined, roomId)
    const at = parts.findIndex(part => part.sessionId === sessionId)
    let index = Number.isInteger(cursor?.part) ? cursor.part : at - 1
    if (at <= 0 || index < 0 || index >= at) return { items: [], cursor: null, startedAt: parts[at]?.startedAt ?? null }
    let nextCursor = cursor
    while (index >= 0) {
      // Aside cards belong to the part that was current when they were asked, so
      // they ride along with that part's history instead of the team view.
      const btw = botId === undefined ? [] : (await rt.btwPartCards?.(botId, parts[index].sessionId)) ?? []
      const page = await partPage(parts, index, nextCursor, false, { hasBtw: btw.length > 0, deliverables })
      const hasContent = page.items.some(item => item.kind !== 'divider') || btw.length > 0
      const emptyWholePart = !hasContent && !Number.isInteger(nextCursor?.beforeSeq) && (page.cursor === null || page.cursor.part !== index)
      if (!emptyWholePart || page.cursor === null) return { ...page, btw, partIndex: index, startedAt: parts[at].startedAt }
      index = page.cursor.part
      nextCursor = page.cursor
    }
    return { items: [], cursor: null, btw: [], startedAt: parts[at].startedAt }
  }

  function stepsItems(events, partId, includeHidden = false) {
    const hidden = includeHidden ? new Set() : new Set(state.exchangeTurns[partId] ?? [])
    // Tool rows inside a mixed Bot+human turn fold only from the human-input boundary on;
    // internal calls that ran before the human typed stay out of the transcript (#3325 review).
    const { humanBoundary, hiddenBotInputTurns } = includeHidden || events.length <= 1
      ? { humanBoundary: new Map(), hiddenBotInputTurns: new Set() }
      : scanTurnBoundaries(events, undefined)
    const visibleAt = (eventTurn, eventIndex) => {
      const boundary = eventTurn === undefined ? undefined : humanBoundary.get(eventTurn)
      const mixed = boundary !== undefined && hiddenBotInputTurns.has(eventTurn)
      if (boundary !== undefined && Number.isInteger(eventIndex) && eventIndex >= boundary) return true
      if (mixed) return false
      return !hidden.has(eventTurn)
    }
    const byTurn = new Map()
    let turn
    for (const [eventIndex, event] of events.entries()) {
      if (event.type === 'turn/start') {
        if (typeof event.data?.turn === 'number' && Number.isInteger(event.data.turn)) turn = event.data.turn
        continue
      }
      if (turn === undefined || !visibleAt(turn, eventIndex)) continue
      if (event.type === 'tool/call') {
        const name = event.data?.name
        if (typeof name !== 'string' || name === 'ask_user' || name === 'show_view' || name === 'request_secret' || isRelayToolCall(event)) continue
        const list = byTurn.get(turn) ?? byTurn.set(turn, []).get(turn)
        list.push({ callId: event.data?.callId ?? null, name, label: toolLabel(name) ?? null })
        continue
      }
      if (event.type === 'tool/result') {
        const callId = event.data?.message?.toolCallId
        const entry = byTurn.get(turn)?.find(tool => tool.callId === callId)
        if (entry !== undefined && typeof event.data?.message?.ok === 'boolean') entry.ok = event.data.message.ok
      }
    }
    for (const tools of byTurn.values()) for (const tool of tools) delete tool.callId
    return byTurn
  }

  async function applySteps(items, events, sessionId, options) {
    const byTurn = stepsItems(events, sessionId, options?.taskView === true)
    const known = pageThinkingMs(events, options)
    for (const [turn, tools] of byTurn) {
      const item = { kind: 'steps', turn, tools, time: items.filter(it => it.turn === turn).at(-1)?.time ?? events.at(-1)?.time }
      const ms = known.has(turn) ? known.get(turn) : await rt.thinkingOf(sessionId, turn).catch(() => undefined)
      if (typeof ms === 'number' && ms > 0) item.ms = ms
      const at = items.reduce((last, it, index) => it.turn === turn ? index : last, -1)
      items.splice(at < 0 ? items.length : at + 1, 0, item)
    }
    return items
  }

  const tailDirLinkError = () => Object.assign(new Error(`chat tail directory is a link or not a directory: ${tailDir}`), { code: TAIL_DIR_LINK })

  const assertRealTailDir = (st) => {
    if (st.isSymbolicLink() || !st.isDirectory()) throw tailDirLinkError()
    return st
  }

  const tailDirGuard = (fd, node, close) => {
    const assertSame = () => {
      const now = assertRealTailDir(lstatSync(tailDir))
      if (!sameNode(now, fd === undefined ? node : fstatSync(fd))) throw tailDirLinkError()
    }
    return {
      assertSame,
      isSame: () => {
        try {
          assertSame()
          return true
        } catch {
          return false
        }
      },
      close,
    }
  }

  const openTailDir = async ({ create, check, tighten = true }) => {
    check()
    let before = await lstat(tailDir).catch(error => (error?.code === 'ENOENT' ? undefined : Promise.reject(error)))
    if (before === undefined) {
      if (!create) return undefined
      check()
      await mkdir(tailDir, { recursive: true, mode: TAIL_DIR_MODE })
      before = await lstat(tailDir)
    }
    assertRealTailDir(before)
    if (TAIL_DIR_OPEN_FLAGS === undefined) {
      check()
      return tailDirGuard(undefined, before, () => {})
    }
    let handle
    try {
      handle = await open(tailDir, TAIL_DIR_OPEN_FLAGS)
    } catch (error) {
      throw isNoFollowRejection(error) ? tailDirLinkError() : error
    }
    try {
      const opened = await handle.stat()
      if (!opened.isDirectory() || !sameNode(opened, before)) throw tailDirLinkError()
      const guard = tailDirGuard(handle.fd, opened, () => handle.close().catch(() => {}))
      check()
      guard.assertSame()
      if (tighten) {
        try { await handle.chmod(TAIL_DIR_MODE) } catch { /* best-effort POSIX tightening */ }
      }
      return guard
    } catch (error) {
      await handle.close().catch(() => {})
      throw error
    }
  }

  const openTailDirSync = (check) => {
    check()
    let before
    try {
      before = lstatSync(tailDir)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      mkdirSync(tailDir, { recursive: true, mode: TAIL_DIR_MODE })
      before = lstatSync(tailDir)
    }
    assertRealTailDir(before)
    if (TAIL_DIR_OPEN_FLAGS === undefined) return tailDirGuard(undefined, before, () => {})
    let fd
    try {
      fd = openSync(tailDir, TAIL_DIR_OPEN_FLAGS)
    } catch (error) {
      throw isNoFollowRejection(error) ? tailDirLinkError() : error
    }
    try {
      const opened = fstatSync(fd)
      if (!opened.isDirectory() || !sameNode(opened, before)) throw tailDirLinkError()
      try { fchmodSync(fd, TAIL_DIR_MODE) } catch { /* best-effort POSIX tightening */ }
      return tailDirGuard(fd, opened, () => {
        try { closeSync(fd) } catch { /* ignore */ }
      })
    } catch (error) {
      try { closeSync(fd) } catch { /* ignore */ }
      throw error
    }
  }

  const writeTailTemp = async (temp, payload, check) => {
    const handle = await open(temp, 'wx', TAIL_FILE_MODE)
    try {
      check()
      if (process.platform !== 'win32') {
        try { await handle.chmod(TAIL_FILE_MODE) } catch { /* best-effort POSIX tightening */ }
        check()
      }
      await handle.writeFile(payload, 'utf8')
    } finally {
      await handle.close()
    }
  }

  const writeTailTempSync = (temp, payload) => {
    const fd = openSync(temp, 'wx', TAIL_FILE_MODE)
    try {
      if (process.platform !== 'win32') {
        try { fchmodSync(fd, TAIL_FILE_MODE) } catch { /* best-effort POSIX tightening */ }
      }
      writeFileSync(fd, payload, 'utf8')
    } finally {
      closeSync(fd)
    }
  }

  const tightenTailFile = async (filePath, check) => {
    if (TAIL_FILE_OPEN_FLAGS === undefined) return
    check()
    let handle
    try { handle = await open(filePath, TAIL_FILE_OPEN_FLAGS) } catch { return }
    try {
      const st = await handle.stat()
      if (!st.isFile() || st.nlink > 1) return
      check()
      try { await handle.chmod(TAIL_FILE_MODE) } catch { /* best-effort POSIX tightening */ }
    } finally {
      await handle.close().catch(() => {})
    }
  }

  const warnTailDirLink = (error) => {
    if (ps.tailDirLinkWarned || ps.tailsDisposed) return
    ps.tailDirLinkWarned = true
    rt.warn('ds-bot: chat tails are not saved: %s', error)
  }

  const clearPendingVerify = (sessionId) => {
    const entry = pendingVerifyTails.get(sessionId)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    pendingVerifyTails.delete(sessionId)
  }

  const clearAllPendingVerifies = () => {
    for (const entry of pendingVerifyTails.values()) clearTimeout(entry.timer)
    pendingVerifyTails.clear()
  }

  const clearTailState = (sessionId) => {
    tails.delete(sessionId)
    fillingTails.delete(sessionId)
    staleLiveOverlays.delete(sessionId)
    staleRefreshPending.delete(sessionId)
    pendingPresentedTail.delete(sessionId)
    incompleteTails.delete(sessionId)
    incompleteRetryAt.delete(sessionId)
    cappedTails.delete(sessionId)
    verifiedTails.delete(sessionId)
    clearPendingVerify(sessionId)
    inheritedTails.delete(sessionId)
    pendingTailTurns.delete(sessionId)
    pendingTailFlushes.delete(sessionId)
  }

  const activeTailSession = sessionId => ctx.get?.('sessions')?.get?.(sessionId)
    ?? ctx.sessions?.get?.(sessionId)
    ?? ctx.get?.('agents')?.get?.(sessionId)?.session

  const deferTailFlush = (sessionId, session, { overwrite = true } = {}) => {
    if (session === undefined) return
    const activeToken = fillingTails.get(sessionId)
    if (activeToken === undefined && !staleRefreshPending.has(sessionId) && !incompleteTails.has(sessionId)) return
    const existing = pendingTailFlushes.get(sessionId)
    if (!overwrite && existing !== undefined && (activeToken === undefined || existing.runToken === activeToken)) return
    pendingTailFlushes.set(sessionId, { session, runToken: activeToken })
  }

  const safeTailFile = (botId) => {
    if (tailDir === undefined || typeof botId !== 'string' || botId === '' || botId === '.' || botId === '..') return undefined
    if (INVALID_TAIL_ID_CHARS.test(botId) || botId.endsWith('.') || botId.endsWith(' ') || WINDOWS_RESERVED_NAME.test(botId)) return undefined
    for (let i = 0; i < botId.length; i += 1) {
      if (botId.charCodeAt(i) < 32) return undefined
    }
    return join(tailDir, `${botId}.json`)
  }

  const ownChatBotOf = (sessionId) => {
    const botId = rt.selfOf?.(sessionId)
    if (botId === undefined) return undefined
    return rt.chatOf?.(botId) === sessionId ? botId : undefined
  }

  const statSessionRevision = async (sessionId) => {
    const persistence = serviceOf(ctx, 'sessionPersistence')
    if (typeof persistence?.stat !== 'function') return { status: 'unavailable', revision: undefined }
    try {
      const snap = await persistence.stat(sessionId)
      if (snap === undefined || snap === null) return { status: 'missing', revision: undefined }
      return typeof snap.revision === 'string' && snap.revision !== ''
        ? { status: 'ok', revision: snap.revision }
        : { status: 'unavailable', revision: undefined }
    } catch (error) {
      if (isMissingStatError(error)) return { status: 'missing', revision: undefined }
      return { status: 'error', revision: undefined, error }
    }
  }

  const readSavedTailSync = (botId, expectedSessionId) => {
    const path = safeTailFile(botId)
    if (path === undefined) return undefined
    try {
      const raw = readFileSync(path, 'utf8')
      return parseSavedTail(raw, expectedSessionId)
    } catch {
      return undefined
    }
  }

  const scheduleVerifyRetry = (sessionId, entry) => {
    if (ps.tailsDisposed || ps.disposed || entry.inFlight || entry.timer !== undefined) return
    const delayMs = Math.max(0, entry.retryAt - Date.now())
    const timer = setTimeout(() => {
      if (pendingVerifyTails.get(sessionId) !== entry) return
      entry.timer = undefined
      if (ps.tailsDisposed || ps.disposed || fillingTails.has(sessionId)) return
      verifyHydratedTail(sessionId)
    }, delayMs)
    timer.unref?.()
    entry.timer = timer
  }

  const verifyHydratedTail = (sessionId) => {
    if (verifiedTails.has(sessionId) || fillingTails.has(sessionId)) return
    const entry = pendingVerifyTails.get(sessionId)
    if (entry === undefined || entry.inFlight) return
    const persistence = serviceOf(ctx, 'sessionPersistence')
    if (typeof persistence?.stat !== 'function') {
      clearPendingVerify(sessionId)
      return
    }
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.inFlight = true
    // Flush a deferred turn/end before the stat so the checked revision already covers it;
    // the backlog write then reuses that revision instead of reading a possibly newer one.
    const flushSession = entry.flushSession
    entry.flushSession = undefined
    void (async () => {
      const flushFailed = flushSession !== undefined && canFlushTails() && !(await flushTailSession(flushSession))
      return flushFailed ? { status: 'error', revision: undefined, flushFailed } : statSessionRevision(sessionId)
    })().then((result) => {
      if (pendingVerifyTails.get(sessionId) !== entry) return
      entry.inFlight = false
      // A failed flush stays pending and is retried with the stat backoff below.
      if (result.flushFailed && entry.flushSession === undefined) entry.flushSession = flushSession
      if (ps.tailsDisposed || ps.disposed || fillingTails.has(sessionId)) return
      const botId = ownChatBotOf(sessionId)
      if (botId === undefined || deletingBots.has(botId)) {
        clearPendingVerify(sessionId)
        return
      }
      if (result.status === 'error') {
        entry.attempts += 1
        const delayMs = VERIFY_TAIL_RETRY_MS[Math.min(entry.attempts - 1, VERIFY_TAIL_RETRY_MS.length - 1)]
        entry.retryAt = Date.now() + delayMs
        if (entry.dirty) scheduleVerifyRetry(sessionId, entry)
        return
      }
      if (result.status === 'ok' && result.revision !== entry.savedRevision) {
        // Live updates seen before this rebuild may belong to a log that was rolled back:
        // the rebuild reads them from the log, and only keeps the pending turn/end flush.
        const laterFlush = entry.flushSession
        clearPendingVerify(sessionId)
        void fillTail(sessionId, { replaceStale: true, flushSession: laterFlush })
        return
      }
      // A turn/end arrived while this check ran: flush it and verify again before settling.
      if (entry.flushSession !== undefined) {
        verifyHydratedTail(sessionId)
        return
      }
      // Revision matched or the session file genuinely does not exist (ENOENT):
      // settle verification and write any live update deferred while unverified,
      // stamped with the revision just verified, never one read later.
      const { dirty } = entry
      clearPendingVerify(sessionId)
      verifiedTails.add(sessionId)
      if (entry.inherited) {
        inheritedTails.set(sessionId, { verifiedRevision: result.status === 'ok' ? result.revision : undefined })
      }
      if (dirty && !incompleteTails.has(sessionId) && !staleRefreshPending.has(sessionId) && !cappedTails.has(sessionId)) {
        const current = tails.get(sessionId)
        if (current !== null && current !== undefined) {
          persistTail(botId, sessionId, current, { revision: result.status === 'ok' ? result.revision : null })
        }
      }
    })
  }

  const hydrateSavedTail = (sessionId) => {
    if (tailDir === undefined || ps.tailsDisposed || ps.disposed) return undefined
    const botId = ownChatBotOf(sessionId)
    if (botId === undefined || deletingBots.has(botId)) return undefined
    const saved = readSavedTailSync(botId, sessionId)
    if (saved === undefined) return undefined
    tails.set(sessionId, saved.tail)
    incompleteTails.delete(sessionId)
    incompleteRetryAt.delete(sessionId)
    inheritedTails.delete(sessionId)
    const persistence = serviceOf(ctx, 'sessionPersistence')
    if (typeof persistence?.stat === 'function' && !verifiedTails.has(sessionId) && !fillingTails.has(sessionId)) {
      clearPendingVerify(sessionId)
      pendingVerifyTails.set(sessionId, {
        savedRevision: saved.revision,
        inherited: saved.tail.lastBotAt !== undefined || saved.tail.latestTurn !== undefined,
        inFlight: false,
        attempts: 0,
        retryAt: 0,
        timer: undefined,
        dirty: false,
        flushSession: undefined,
      })
      verifyHydratedTail(sessionId)
    }
    return saved.tail
  }

  const captureTailLease = () => {
    if (typeof rt.teamWriteLease === 'function') return rt.teamWriteLease()
    return deps.readOnly() ? undefined : true
  }

  const canFlushTails = () => typeof ctx.sessions?.flush === 'function'
    && ps.tailsAcceptingWrites && !ps.tailsDisposed && !ps.disposed && captureTailLease() !== undefined

  const flushTailSession = async (session) => {
    if (session === undefined || !canFlushTails()) return false
    try {
      return (await ctx.sessions.flush(session)) !== false
    } catch {
      return false
    }
  }

  const holdsTailLease = (lease, label) => {
    try {
      if (ps.tailsDisposed || lease === undefined) return false
      if (typeof rt.assertTeamWriteLease === 'function') rt.assertTeamWriteLease(lease, label)
      else if (deps.readOnly()) return false
      return true
    } catch {
      return false
    }
  }

  const tightenExistingTails = () => {
    if (ps.tailPermsTightened || ps.tailPermSweep !== undefined || process.platform === 'win32' || tailDir === undefined || !ps.tailsAcceptingWrites || ps.tailsDisposed || ps.disposed) return
    const lease = captureTailLease()
    if (lease === undefined) return
    const checkLease = () => {
      if (!ps.tailsAcceptingWrites || ps.tailsDisposed || ps.disposed) throw Object.assign(new Error('chat tail writer stopped'), { code: 'ELOCKLOST' })
      if (typeof rt.assertTeamWriteLease === 'function') rt.assertTeamWriteLease(lease, 'tail:perms')
      else if (deps.readOnly()) throw Object.assign(new Error('This host cannot write the Bot team (tail:perms)'), { code: 'bot/read-only' })
    }
    const run = (async () => {
      let guard
      try {
        guard = await openTailDir({ create: false, check: checkLease })
        if (guard === undefined) {
          checkLease()
          ps.tailPermsTightened = true
          return
        }
        const checkChild = () => {
          checkLease()
          guard.assertSame()
        }
        checkChild()
        const entries = await readdir(tailDir, { withFileTypes: true }).catch(() => [])
        for (const entry of entries) {
          if (!entry.isFile() || (!entry.name.endsWith('.json') && !entry.name.endsWith('.tmp'))) continue
          await tightenTailFile(join(tailDir, entry.name), checkChild)
        }
        checkChild()
        ps.tailPermsTightened = true
      } catch { /* lease lost or directory changed: stop; best-effort POSIX tightening */ } finally {
        await guard?.close()
      }
    })().finally(() => {
      if (ps.tailPermSweep === run) ps.tailPermSweep = undefined
    })
    ps.tailPermSweep = run
  }

  const scheduleTailPermsTighten = () => {
    if (ps.tailPermsTightened || process.platform === 'win32' || tailDir === undefined || !ps.tailsAcceptingWrites || ps.tailsDisposed || ps.disposed) return
    if (captureTailLease() !== undefined) {
      tightenExistingTails()
      return
    }
    if (typeof rt.load === 'function' && rt.hasLoaded?.() === false && !ps.tailPermsLoadWired) {
      ps.tailPermsLoadWired = true
      void Promise.resolve()
        .then(() => (ps.disposed || ps.tailsDisposed || !ps.tailsAcceptingWrites ? undefined : rt.load()))
        .then(() => tightenExistingTails())
        .catch(() => {})
    }
  }

  const assertTailWriteAllowed = (lease, botId, sessionId, seq, { allowDeleting = false } = {}) => {
    if (ps.tailsDisposed) throw Object.assign(new Error(`chat tail writer stopped for ${botId}`), { code: 'ELOCKLOST' })
    if (typeof rt.assertTeamWriteLease === 'function') {
      rt.assertTeamWriteLease(lease, `tail:${botId}`)
    } else if (deps.readOnly()) {
      throw Object.assign(new Error(`This host cannot write the Bot team (tail:${botId})`), { code: 'bot/read-only' })
    }
    if (!allowDeleting) {
      if (deletingBots.has(botId) || rt.botOf?.(botId) === undefined || rt.chatOf?.(botId) !== sessionId || tailWriteSeq.get(botId) !== seq) {
        throw Object.assign(new Error(`stale chat tail write for ${botId}`), { code: 'ETAILSTALE' })
      }
    }
  }

  const persistTail = (botId, sessionId, tail, { revision, flushSession, expectRevision, liveSession } = {}) => {
    const target = safeTailFile(botId)
    if (target === undefined || tail === null || tail === undefined) return
    if (!ps.tailsAcceptingWrites || ps.tailsDisposed || deletingBots.has(botId) || pendingVerifyTails.has(sessionId) || rt.botOf?.(botId) === undefined || rt.chatOf?.(botId) !== sessionId) return
    const lease = captureTailLease()
    if (lease === undefined) return
    scheduleTailPermsTighten()
    const seq = (tailWriteSeq.get(botId) ?? 0) + 1
    tailWriteSeq.set(botId, seq)
    const snapshot = {
      session: sessionId,
      lastAt: tail.lastAt,
      preview: tail.preview,
      ...(tail.lastBotAt !== undefined ? { lastBotAt: tail.lastBotAt } : {}),
      ...(tail.latestTurn !== undefined ? { latestTurn: tail.latestTurn } : {}),
      ...(tail.carried === true ? { carried: true } : {}),
    }
    const pendingEntry = { lease, sessionId, seq, target, snapshot, revision, expectRevision }
    pendingTailSnapshots.set(botId, pendingEntry)
    const prevQueue = tailWrites.get(botId) ?? Promise.resolve()
    const run = prevQueue.then(async () => {
      const checkCommit = () => assertTailWriteAllowed(lease, botId, sessionId, seq)
      checkCommit()
      if (expectRevision !== undefined) {
        const now = await statSessionRevision(sessionId)
        checkCommit()
        if (now.status !== 'ok' || now.revision !== expectRevision) {
          if (pendingTailSnapshots.get(botId)?.seq === seq) pendingTailSnapshots.delete(botId)
          if (ps.tailsAcceptingWrites && !ps.tailsDisposed && !ps.disposed) {
            if (!fillingTails.has(sessionId)) {
              // The log moved or rolled back since the read: rebuild with replaceStale: true so
              // stale in-memory tail fields from the superseded revision are never merged back.
              void fillTail(sessionId, { replaceStale: true, flushSession })
            } else if (flushSession !== undefined) {
              deferTailFlush(sessionId, flushSession, { overwrite: false })
            }
          }
          return
        }
        pendingEntry.expectRevision = undefined
      }
      let flushed = true
      if (flushSession !== undefined && typeof ctx.sessions?.flush === 'function') {
        flushed = await ctx.sessions.flush(flushSession).then(result => result !== false, () => false)
        checkCommit()
        if (!flushed && ps.tailsAcceptingWrites && !ps.tailsDisposed && !ps.disposed) {
          if (!fillingTails.has(sessionId)) {
            staleRefreshPending.add(sessionId)
            if (!staleLiveOverlays.has(sessionId)) staleLiveOverlays.set(sessionId, {})
            incompleteRetryAt.set(sessionId, Date.now() + INCOMPLETE_TAIL_RETRY_COOLDOWN_MS)
          }
          deferTailFlush(sessionId, flushSession, { overwrite: false })
        }
      }
      // After a failed flush the log may lack these live updates: write without a revision.
      const resolvedRevision = revision === null || !flushed
        ? undefined
        : revision !== undefined
          ? revision
          : (await statSessionRevision(sessionId)).revision
      checkCommit()
      // Cached lastBotAt/latestTurn were only verified against `verifiedRevision`; when the log
      // has moved on, rebuild them from it instead of stamping them anew.
      const inherited = inheritedTails.get(sessionId)
      if (revision === undefined && inherited !== undefined && resolvedRevision !== inherited.verifiedRevision) {
        if (pendingTailSnapshots.get(botId)?.seq === seq) pendingTailSnapshots.delete(botId)
        if (ps.tailsAcceptingWrites && !ps.tailsDisposed && !ps.disposed) {
          const rebuildFlush = (!flushed ? flushSession : undefined)
            ?? (flushSession === undefined ? (activeTailSession(sessionId) ?? liveSession) : undefined)
          if (!fillingTails.has(sessionId)) {
            void fillTail(sessionId, { replaceStale: true, ...(rebuildFlush !== undefined ? { flushSession: rebuildFlush } : {}) })
          } else if (rebuildFlush !== undefined) {
            deferTailFlush(sessionId, rebuildFlush, { overwrite: false })
          }
        }
        return
      }
      // Carry the verified revision onto the pending snapshot so a synchronous
      // shutdown flush after this point preserves it instead of dropping revision.
      pendingEntry.revision = resolvedRevision
      const payload = JSON.stringify({
        ...snapshot,
        ...(typeof resolvedRevision === 'string' && resolvedRevision !== '' ? { revision: resolvedRevision } : {}),
      })
      const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      let guard
      let tempMayExist = false
      try {
        guard = await openTailDir({ create: true, check: checkCommit })
        const checkChild = () => {
          checkCommit()
          guard.assertSame()
        }
        checkChild()
        tempMayExist = true
        await writeTailTemp(temp, payload, checkChild)
        // replaceFile runs checkChild with no await before every rename attempt, Windows retries included.
        // Clear tempMayExist and pendingTailSnapshots synchronously inside onReplaced so no
        // microtask gap remains between renameSync and a concurrent disposeChatTails().
        await replaceFile(temp, target, checkChild, {
          sync: true,
          onReplaced: () => {
            tempMayExist = false
            if (pendingTailSnapshots.get(botId)?.seq === seq) pendingTailSnapshots.delete(botId)
          },
        })
      } catch (error) {
        // Remove our temp only while chat-tails is still the directory it was made in.
        if (tempMayExist && error?.code !== 'EEXIST' && guard?.isSame() && holdsTailLease(lease, `tail:${botId}`)) {
          await unlink(temp).catch(() => {})
        }
        if (error?.code === TAIL_DIR_LINK) {
          warnTailDirLink(error)
          return
        }
        if (!ps.tailsDisposed && !isExpectedTailAbort(error)) {
          rt.warn('ds-bot: chat tail for %s not saved: %s', botId, error)
        }
      } finally {
        await guard?.close()
        if (pendingTailSnapshots.get(botId)?.seq === seq) pendingTailSnapshots.delete(botId)
      }
    })
    const settled = run.catch(() => {})
    tailWrites.set(botId, settled)
    void settled.finally(() => {
      if (tailWrites.get(botId) === settled) tailWrites.delete(botId)
    })
  }

  function migrateOwnChatTail(botId, oldSessionId, freshId, snapshot) {
    if (botId === undefined || freshId === undefined || ps.tailsDisposed || ps.disposed || deletingBots.has(botId)) return
    if (rt.chatOf?.(botId) !== freshId) return
    const source = (snapshot !== undefined && snapshot !== null ? snapshot : tails.get(oldSessionId))
      ?? (oldSessionId !== undefined ? readSavedTailSync(botId, oldSessionId)?.tail : undefined)
    if (source === null || source === undefined) return
    // Carry preview and timestamps onto the fresh part, never latestTurn: the new Session's turns start at 1.
    // Mark `carried: true` so a post-switch revision bump from route/handoff metadata does not wipe the preview.
    const carried = {
      lastAt: source.lastAt,
      preview: source.preview,
      ...(source.lastBotAt !== undefined ? { lastBotAt: source.lastBotAt } : {}),
      carried: true,
    }
    const existing = tails.get(freshId)
    const merged = mergeTail(existing, carried)
    tails.set(freshId, merged)
    clearPendingVerify(freshId)
    fillingTails.delete(freshId)
    staleLiveOverlays.delete(freshId)
    staleRefreshPending.delete(freshId)
    pendingTailTurns.delete(freshId)
    inheritedTails.delete(freshId)
    incompleteTails.delete(freshId)
    incompleteRetryAt.delete(freshId)
    cappedTails.delete(freshId)
    pendingTailFlushes.delete(freshId)
    persistTail(botId, freshId, merged)
  }

  const removeTailArtifacts = async (botId, lease) => {
    const path = safeTailFile(botId)
    if (path === undefined || lease === undefined) return
    const checkLease = () => assertTailWriteAllowed(lease, botId, undefined, undefined, { allowDeleting: true })
    let guard
    try {
      guard = await openTailDir({ create: false, check: checkLease, tighten: false })
      if (guard === undefined) return
      const checkChild = () => {
        checkLease()
        guard.assertSame()
      }
      checkChild()
      rmSync(path, { force: true })
      const prefix = `${botId}.json.`
      const entries = await readdir(tailDir).catch(() => [])
      for (const name of entries) {
        if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
        checkChild()
        try { unlinkSync(join(tailDir, name)) } catch { /* best-effort orphan sweep */ }
      }
    } catch (error) {
      if (error?.code !== TAIL_DIR_LINK) throw error
    } finally {
      await guard?.close()
    }
  }

  const dropBotTail = async (botId) => {
    // Capture the write lease BEFORE awaiting any queued writes so a lock takeover
    // while draining cannot delete files written by the new owner.
    const lease = captureTailLease()
    // Keep botId marked as deleting for the rest of this runtime's lifetime: roster.js
    // still stops turns and releases sessions after delete hooks return, so late events
    // must never recreate the deleted Bot's plaintext preview file.
    deletingBots.add(botId)
    pendingTailSnapshots.delete(botId)
    tailWriteSeq.set(botId, (tailWriteSeq.get(botId) ?? 0) + 1)
    const bot = rt.botOf?.(botId)
    const ids = new Set([
      botId,
      rt.chatOf?.(botId),
      ...(bot?.segments ?? []).map(seg => seg?.sessionId),
    ].filter(Boolean))
    for (const id of ids) clearTailState(id)
    const pending = tailWrites.get(botId)
    if (pending !== undefined) await pending
    if (lease === undefined) return
    try {
      await removeTailArtifacts(botId, lease)
    } catch (error) {
      if (!ps.tailsDisposed && !isExpectedTailAbort(error)) {
        rt.warn('ds-bot: chat tail for %s not removed: %s', botId, error)
      }
    }
  }

  const flushPendingTailsSync = () => {
    for (const [botId, entry] of [...pendingTailSnapshots.entries()]) {
      pendingTailSnapshots.delete(botId)
      if (entry.expectRevision !== undefined) continue
      try {
        assertTailWriteAllowed(entry.lease, botId, entry.sessionId, entry.seq)
      } catch {
        continue
      }
      // Supersede the queued async write so it skips once resumed.
      tailWriteSeq.set(botId, entry.seq + 1)
      const temp = `${entry.target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      const checkCommit = () => assertTailWriteAllowed(entry.lease, botId, entry.sessionId, entry.seq + 1)
      let guard
      let tempMayExist = false
      try {
        guard = openTailDirSync(checkCommit)
        const checkChild = () => {
          checkCommit()
          guard.assertSame()
        }
        checkChild()
        tempMayExist = true
        writeTailTempSync(temp, JSON.stringify({
          ...entry.snapshot,
          ...(typeof entry.revision === 'string' && entry.revision !== '' ? { revision: entry.revision } : {}),
        }))
        replaceFileSync(temp, entry.target, checkChild)
        tempMayExist = false
      } catch (error) {
        if (tempMayExist && error?.code !== 'EEXIST' && guard?.isSame() && holdsTailLease(entry.lease, `tail:${botId}`)) {
          try { unlinkSync(temp) } catch { /* ignore */ }
        }
        if (error?.code === TAIL_DIR_LINK) warnTailDirLink(error)
      } finally {
        guard?.close()
      }
    }
  }

  function disposeChatTails() {
    // Stop accepting new tail writes and synchronously commit any queued snapshots
    // before store.js flips `stopped = true` during parallel Cordis disposal.
    ps.tailsAcceptingWrites = false
    ps.offTailAdopted?.()
    clearAllPendingVerifies()
    flushPendingTailsSync()
    const inFlight = [...tailWrites.values(), ...(ps.tailPermSweep === undefined ? [] : [ps.tailPermSweep])]
    return Promise.allSettled(inFlight).finally(() => {
      ps.tailsDisposed = true
      deletingBots.clear()
    })
  }

  const projectionLatestTurn = async (sessionId) => {
    let latest
    const liveSession = ctx.get?.('agents')?.get?.(sessionId)?.session ?? ctx.get?.('sessions')?.get?.(sessionId)
    if (liveSession !== undefined) {
      const projections = ctx.get?.('sessionProjections')
      try {
        latest = maxTurn(latest, positiveTurn(projections?.stateOf?.(liveSession, 'dsBotAnchor')?.turn))
      } catch { /* projection unavailable */ }
      if (latest !== undefined) return latest
    }
    if (typeof ctx.sessionController?.projections === 'function') {
      try {
        const res = await ctx.sessionController.projections({ sessionId }, AbortSignal.timeout(HISTORY_TIMEOUT_MS))
        const values = res?.values ?? res
        const outline = values?.turnOutline
        if (Array.isArray(outline) && outline.length > 0) latest = maxTurn(latest, positiveTurn(outline.at(-1)?.turn))
        latest = maxTurn(latest, positiveTurn(values?.dsBotAnchor?.turn))
      } catch { /* fall back to page scan */ }
    }
    return latest
  }

  const applyTail = (sessionId, item) => {
    const prev = tails.get(sessionId)
    const lastBotAt = isBotReplyItem(item) ? (item.time ?? 0) : prev?.lastBotAt
    const latestTurn = maxTurn(prev?.latestTurn, positiveTurn(item.turn))
    const next = {
      lastAt: item.time ?? 0,
      preview: previewText(item),
      ...(lastBotAt !== undefined ? { lastBotAt } : {}),
      ...(latestTurn !== undefined ? { latestTurn } : {}),
    }
    tails.set(sessionId, next)
    return next
  }

  async function scanTailPages(sessionId, signal) {
    let beforeSeq
    let latest
    let lastBotAt
    let hasMoreRemaining = false
    let latestTurn = await projectionLatestTurn(sessionId)
    for (let pages = 0; pages < 10; pages += 1) {
      const page = await ctx.sessionController.page({
        address: { kind: 'session', sessionId },
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        maxMessages: EARLIER_PAGE,
      }, signal)
      const events = page.records.map(record => record.event)
      for (const event of events) {
        latestTurn = maxTurn(latestTurn, positiveTurn(event?.data?.turn))
      }
      if (latest === undefined || lastBotAt === undefined) {
        const seedTurn = page.hasMore && events[0]?.type !== 'turn/start' && (state.exchangeTurns[sessionId]?.length ?? 0) > 0
          ? await turnBefore(sessionId, events[0]?.seq, signal)
          : undefined
        const reversed = displayItems(sessionId, events, undefined, seedTurn).reverse()
        if (latest === undefined) {
          const found = reversed.find(item => PREVIEWABLE.has(item.kind))
          if (found !== undefined) latest = { lastAt: found.time ?? 0, preview: previewText(found) }
        }
        if (latest !== undefined && lastBotAt === undefined) {
          const botRow = reversed.find(isBotReplyItem)
          if (botRow !== undefined) lastBotAt = botRow.time ?? 0
        }
      }
      hasMoreRemaining = Boolean(page.hasMore) && events.length > 0
      if (latest !== undefined && latestTurn !== undefined && lastBotAt !== undefined) break
      if (!hasMoreRemaining) break
      beforeSeq = events[0]?.seq
    }
    return { latest, lastBotAt, latestTurn, hasMoreRemaining }
  }

  const fillTail = async (sessionId, { replaceStale = false, flushSession } = {}) => {
    // Walk newest pages back until a previewable row, the latest turn number and the latest Bot
    // reply are known; chats almost always find all three on page one, and a long tool turn that
    // splits across the 60-event boundary keeps walking until it recovers its turn number.
    const runToken = Symbol('fillTail')
    fillingTails.set(sessionId, runToken)
    const pendingVerify = pendingVerifyTails.get(sessionId)
    const startFlush = flushSession ?? pendingVerify?.flushSession
    if (pendingVerify !== undefined) clearPendingVerify(sessionId)
    const carriedFlush = pendingTailFlushes.get(sessionId)
    const initialFlush = startFlush ?? (carriedFlush?.runToken === undefined ? carriedFlush?.session : undefined)
    if (initialFlush !== undefined) pendingTailFlushes.set(sessionId, { session: initialFlush, runToken })
    else pendingTailFlushes.delete(sessionId)
    // A rebuild keeps one live overlay until it publishes, so a failed or drifted read hands it
    // on to the retry instead of dropping live updates. The overlay only holds live updates that
    // arrived once this rebuild (or an earlier attempt at it) started: older ones may belong to a
    // log that was rolled back, and the read brings back the survivors. Pending turn/end flushes
    // live in `pendingTailFlushes` (bound to `runToken` while a read is active) so both cold and
    // replaceStale reads flush without leaving orphan overlays.
    let liveOverlay
    if (replaceStale) {
      staleRefreshPending.add(sessionId)
      liveOverlay = staleLiveOverlays.get(sessionId) ?? {}
      liveOverlay.runToken = runToken
      staleLiveOverlays.set(sessionId, liveOverlay)
    }
    const prevAtStart = tails.get(sessionId)
    try {
      let statBeforeRead
      let latest
      let lastBotAt
      let latestTurn
      let hasMoreRemaining
      for (let attempt = 0; ; attempt += 1) {
        const queuedFlush = pendingTailFlushes.get(sessionId)
        const flushNow = queuedFlush?.runToken === runToken ? queuedFlush.session : undefined
        if (flushNow !== undefined) {
          pendingTailFlushes.delete(sessionId)
          const flushed = await flushTailSession(flushNow)
          if (fillingTails.get(sessionId) !== runToken) return
          if (!flushed && pendingTailFlushes.get(sessionId)?.runToken !== runToken) {
            pendingTailFlushes.set(sessionId, { session: flushNow, runToken })
          }
        }
        const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)
        statBeforeRead = await statSessionRevision(sessionId)
        if (fillingTails.get(sessionId) !== runToken) return
        const scanned = await scanTailPages(sessionId, signal)
        latest = scanned.latest
        lastBotAt = scanned.lastBotAt
        latestTurn = scanned.latestTurn
        hasMoreRemaining = scanned.hasMoreRemaining
        if (fillingTails.get(sessionId) !== runToken) return
        // The pages describe `statBeforeRead` only while the log is still there. When it moved
        // during the read, discard unconfirmed live updates from the superseded revision (keeping
        // any pending flush) and read again from the new revision.
        const statAfterRead = await statSessionRevision(sessionId)
        if (fillingTails.get(sessionId) !== runToken) return
        if (statAfterRead.status === statBeforeRead.status && statAfterRead.revision === statBeforeRead.revision) break
        pendingTailTurns.delete(sessionId)
        if (!replaceStale) {
          // A cold read that saw the log move or roll back mid-read upgrades in place to
          // replaceStale so live updates collected on the superseded revision are never merged back.
          replaceStale = true
          staleRefreshPending.add(sessionId)
          liveOverlay = { runToken }
          staleLiveOverlays.set(sessionId, liveOverlay)
        } else if (liveOverlay !== undefined) {
          delete liveOverlay.lastAt
          delete liveOverlay.preview
          delete liveOverlay.lastBotAt
          delete liveOverlay.latestTurn
        }
        if (attempt + 1 >= TAIL_READ_DRIFT_REREADS) {
          throw Object.assign(new Error(`chat tail log kept moving during the read: ${sessionId}`), { code: 'ETAILDRIFT' })
        }
      }
      const revisionBeforeRead = statBeforeRead.status === 'ok'
        ? statBeforeRead.revision
        : statBeforeRead.status === 'error'
          ? null
          : undefined
      const prev = tails.get(sessionId)
      const bufferedTurn = pendingTailTurns.get(sessionId)
      pendingTailTurns.delete(sessionId)
      const queuedFlush = pendingTailFlushes.get(sessionId)
      const lateFlush = queuedFlush?.runToken === runToken ? queuedFlush.session : undefined
      if (queuedFlush?.runToken === runToken) pendingTailFlushes.delete(sessionId)
      const overlay = replaceStale && staleLiveOverlays.get(sessionId)?.runToken === runToken
        ? staleLiveOverlays.get(sessionId)
        : undefined
      if (replaceStale && staleLiveOverlays.get(sessionId)?.runToken === runToken) staleLiveOverlays.delete(sessionId)
      if (prev === undefined) return
      const incomingTurn = maxTurn(latestTurn, bufferedTurn)
      const preserveCarried = replaceStale
        && latest === undefined
        && !hasMoreRemaining
        && prevAtStart !== null
        && prevAtStart !== undefined
        && prevAtStart.carried === true
      const incoming = preserveCarried
        ? {
            lastAt: prevAtStart.lastAt,
            preview: prevAtStart.preview,
            ...(prevAtStart.lastBotAt !== undefined ? { lastBotAt: prevAtStart.lastBotAt } : {}),
            ...(incomingTurn !== undefined ? { latestTurn: incomingTurn } : {}),
            carried: true,
          }
        : {
            ...(latest ?? { lastAt: 0, preview: '' }),
            ...(lastBotAt !== undefined ? { lastBotAt } : {}),
            ...(incomingTurn !== undefined ? { latestTurn: incomingTurn } : {}),
          }
      // On a revision-mismatch refresh, never inherit stale lastBotAt/latestTurn from `prevAtStart`;
      // overlay only the live events that arrived *during* this refresh onto the fresh log scan.
      let merged
      let concurrentLiveUpdate = false
      if (replaceStale) {
        const overlayHasPreview = overlay?.lastAt !== undefined && overlay?.preview !== undefined
        const overlayHasData = overlayHasPreview || overlay?.lastBotAt !== undefined || overlay?.latestTurn !== undefined
        concurrentLiveUpdate = overlayHasData || lateFlush !== undefined
        if (overlayHasData) {
          const base = overlayHasPreview && overlay.lastAt > incoming.lastAt
            ? { lastAt: overlay.lastAt, preview: overlay.preview }
            : { lastAt: incoming.lastAt, preview: incoming.preview }
          const mergedBotAt = maxNumber(overlay.lastBotAt, incoming.lastBotAt)
          const mergedTurn = maxTurn(overlay.latestTurn, incoming.latestTurn)
          const carried = !overlayHasPreview && incoming.carried === true
          merged = {
            ...base,
            ...(mergedBotAt !== undefined ? { lastBotAt: mergedBotAt } : {}),
            ...(mergedTurn !== undefined ? { latestTurn: mergedTurn } : {}),
            ...(carried ? { carried: true } : {}),
          }
        } else {
          merged = incoming
        }
      } else {
        concurrentLiveUpdate = prev !== prevAtStart || bufferedTurn !== undefined || lateFlush !== undefined
        merged = mergeTail(prev, incoming)
      }
      tails.set(sessionId, merged)
      // The rebuilt fields come from the log itself, so nothing inherited from the cache is left.
      if (replaceStale) inheritedTails.delete(sessionId)
      // Only persist when we either found a previewable row or reached the start of the
      // Session. A 10-page cap stop with remaining history is stored in `cappedTails` so
      // we avoid persisting an unconfirmed empty tail without self-retrying every chatTail().
      const exhaustedWithoutPreview = latest === undefined && hasMoreRemaining
      incompleteTails.delete(sessionId)
      staleRefreshPending.delete(sessionId)
      incompleteRetryAt.delete(sessionId)
      if (exhaustedWithoutPreview) {
        cappedTails.add(sessionId)
      } else {
        cappedTails.delete(sessionId)
        verifiedTails.add(sessionId)
        const currentBotId = ownChatBotOf(sessionId)
        if (currentBotId !== undefined) {
          // A turn/end that arrived during the read is flushed before the revision is read; the
          // write first checks the log is still at the revision the pages were read at.
          const publishFlush = lateFlush ?? (concurrentLiveUpdate ? startFlush : undefined)
          persistTail(currentBotId, sessionId, merged, {
            revision: publishFlush !== undefined ? undefined : revisionBeforeRead,
            ...(typeof revisionBeforeRead === 'string' ? { expectRevision: revisionBeforeRead } : {}),
            ...(publishFlush !== undefined ? { flushSession: publishFlush } : {}),
          })
        }
      }
      if (merged.lastAt > 0 || merged.preview !== '' || merged.latestTurn !== undefined) rt.notifyLive?.()
    } catch {
      if (fillingTails.get(sessionId) !== runToken) return
      pendingTailTurns.delete(sessionId)
      const keepForRetry = tails.get(sessionId) !== null && tails.has(sessionId)
      const failedOverlay = staleLiveOverlays.get(sessionId)
      if (failedOverlay?.runToken === runToken) {
        // Keep the live overlay for the retry; only this run's token goes.
        if (replaceStale && keepForRetry) delete failedOverlay.runToken
        else staleLiveOverlays.delete(sessionId)
      }
      const failedFlush = pendingTailFlushes.get(sessionId)
      if (failedFlush?.runToken === runToken) {
        if (keepForRetry) delete failedFlush.runToken
        else pendingTailFlushes.delete(sessionId)
      }
      if (tails.get(sessionId) === null) {
        tails.delete(sessionId)
        staleRefreshPending.delete(sessionId)
      } else if (tails.has(sessionId)) {
        // Keep current preview in memory for display, block persisting unverified/partial data,
        // and schedule a retry after cooldown (preserving `replaceStale` if this was a revision refresh).
        if (replaceStale) staleRefreshPending.add(sessionId)
        else incompleteTails.add(sessionId)
        incompleteRetryAt.set(sessionId, Date.now() + INCOMPLETE_TAIL_RETRY_COOLDOWN_MS)
      }
    } finally {
      if (fillingTails.get(sessionId) === runToken) fillingTails.delete(sessionId)
      if (pendingTailFlushes.get(sessionId)?.runToken === runToken) pendingTailFlushes.delete(sessionId)
      if (staleLiveOverlays.get(sessionId)?.runToken === runToken) staleLiveOverlays.delete(sessionId)
    }
  }

  const onTailAdopted = () => {
    tails.clear()
    fillingTails.clear()
    staleLiveOverlays.clear()
    staleRefreshPending.clear()
    pendingPresentedTail.clear()
    incompleteTails.clear()
    incompleteRetryAt.clear()
    cappedTails.clear()
    verifiedTails.clear()
    clearAllPendingVerifies()
    inheritedTails.clear()
    pendingTailTurns.clear()
    pendingTailFlushes.clear()
    ps.tailPermsTightened = false
    scheduleTailPermsTighten()
  }

  const getChatTail = sessionId => {
    const botId = ownChatBotOf(sessionId)
    if (botId !== undefined && deletingBots.has(botId)) return undefined
    if (!tails.has(sessionId)) {
      const saved = hydrateSavedTail(sessionId)
      if (saved !== undefined) return saved
      tails.set(sessionId, null)
      void fillTail(sessionId)
      return undefined
    }
    if ((incompleteTails.has(sessionId) || staleRefreshPending.has(sessionId)) && !fillingTails.has(sessionId)) {
      const nextTry = incompleteRetryAt.get(sessionId) ?? 0
      if (Date.now() >= nextTry) void fillTail(sessionId, { replaceStale: staleRefreshPending.has(sessionId) })
    } else {
      const pendingVerify = pendingVerifyTails.get(sessionId)
      if (pendingVerify !== undefined && !pendingVerify.inFlight && !fillingTails.has(sessionId) && Date.now() >= pendingVerify.retryAt) {
        verifyHydratedTail(sessionId)
      }
    }
    return tails.get(sessionId) ?? undefined
  }

  const onTailSessionEvent = (session, event) => {
    const tracked = tails.has(session.id)
    const botId = ownChatBotOf(session.id)
    if (!tracked && botId === undefined) return
    if (botId !== undefined && deletingBots.has(botId)) return
    try {
      const eventTurn = positiveTurn(event?.data?.turn)
      const items = displayItems(session.id, [event], session).filter(item => PREVIEWABLE.has(item.kind))
      const isTurnEnd = event?.type === 'turn/end'
      const isPresented = event?.type === 'deliverables/presented' && Array.isArray(event?.data?.files) && event.data.files.length > 0
      if (!tracked) {
        if (eventTurn === undefined && items.length === 0 && !isTurnEnd && !isPresented) return
        if (hydrateSavedTail(session.id) === undefined) {
          tails.set(session.id, null)
          void fillTail(session.id)
        }
      }
      if (isPresented && items.length === 0) pendingPresentedTail.add(session.id)
      const overlay = staleLiveOverlays.get(session.id)
      // Any fillTail in flight (cold or replaceStale) or waiting to retry keeps the turn/end flush
      // until it publishes, without creating an orphan staleLiveOverlays entry.
      if (isTurnEnd) deferTailFlush(session.id, session)
      let changed = false
      if (eventTurn !== undefined) {
        if (overlay !== undefined) overlay.latestTurn = maxTurn(overlay.latestTurn, eventTurn)
        const prev = tails.get(session.id)
        if (prev === null) {
          pendingTailTurns.set(session.id, maxTurn(pendingTailTurns.get(session.id), eventTurn))
        } else if (prev !== undefined) {
          const nextTurn = maxTurn(prev.latestTurn, eventTurn)
          if (nextTurn !== prev.latestTurn) {
            tails.set(session.id, { ...prev, latestTurn: nextTurn })
            changed = true
          }
        }
      }
      for (const item of items) {
        if (overlay !== undefined) {
          overlay.lastAt = item.time ?? 0
          overlay.preview = previewText(item)
          if (isBotReplyItem(item)) overlay.lastBotAt = item.time ?? 0
          const itemTurn = positiveTurn(item.turn)
          if (itemTurn !== undefined) overlay.latestTurn = maxTurn(overlay.latestTurn, itemTurn)
        }
        applyTail(session.id, item)
        if (isBotReplyItem(item)) {
          cappedTails.delete(session.id)
          pendingPresentedTail.delete(session.id)
        }
        changed = true
      }
      // If the turn delivered files without a visible text reply (e.g. files-only `[PASS]`),
      // live per-event displayItems cannot pair the delivery with the stripped reply; flush
      // and reconcile from the session page on `turn/end` instead of pinning the old preview.
      if (isTurnEnd && pendingPresentedTail.delete(session.id)) {
        if (botId !== undefined && !deletingBots.has(botId)) {
          void (async () => {
            const flushed = await flushTailSession(session)
            if (ps.tailsDisposed || ps.disposed || deletingBots.has(botId) || rt.chatOf?.(botId) !== session.id) return
            if (!tails.has(session.id)) tails.set(session.id, null)
            await fillTail(session.id, { replaceStale: true, ...(flushed || !canFlushTails() ? {} : { flushSession: session }) })
          })()
        }
        return
      }
      const pendingVerify = pendingVerifyTails.get(session.id)
      if (pendingVerify !== undefined && (changed || isTurnEnd)) {
        pendingVerify.dirty = true
        if (isTurnEnd) pendingVerify.flushSession = session
        if (!pendingVerify.inFlight && !fillingTails.has(session.id)) {
          if (Date.now() >= pendingVerify.retryAt) verifyHydratedTail(session.id)
          else scheduleVerifyRetry(session.id, pendingVerify)
        }
      }
      // On `turn/end`, refresh the persisted revision after the session log flushes so
      // non-previewable trailing events (`step/end`, `turn/end`) do not cause revision drift on restart.
      if ((changed || isTurnEnd) && botId !== undefined && !fillingTails.has(session.id) && !incompleteTails.has(session.id) && !staleRefreshPending.has(session.id) && !pendingVerifyTails.has(session.id) && !cappedTails.has(session.id)) {
        const current = tails.get(session.id)
        if (current !== null && current !== undefined) {
          persistTail(botId, session.id, current, isTurnEnd ? { flushSession: session } : { liveSession: session })
        }
      }
    } catch { /* a tail miss must never take out the other listeners */ }
  }

  return {
    partsOf,
    partsOfTaskRecord,
    partsOfTask,
    partsOfThread,
    partLines,
    redactText,
    toolArgSummary,
    recentToolActivity,
    handoffLines,
    scanTurnBoundaries,
    displayItems,
    turnBefore,
    partPage,
    earlierPage,
    stepsItems,
    applySteps,
    tailDirLinkError,
    assertRealTailDir,
    tailDirGuard,
    openTailDir,
    openTailDirSync,
    writeTailTemp,
    writeTailTempSync,
    tightenTailFile,
    warnTailDirLink,
    clearPendingVerify,
    clearAllPendingVerifies,
    clearTailState,
    activeTailSession,
    deferTailFlush,
    safeTailFile,
    ownChatBotOf,
    statSessionRevision,
    readSavedTailSync,
    scheduleVerifyRetry,
    verifyHydratedTail,
    hydrateSavedTail,
    captureTailLease,
    canFlushTails,
    flushTailSession,
    holdsTailLease,
    tightenExistingTails,
    scheduleTailPermsTighten,
    assertTailWriteAllowed,
    persistTail,
    migrateOwnChatTail,
    removeTailArtifacts,
    dropBotTail,
    flushPendingTailsSync,
    disposeChatTails,
    projectionLatestTurn,
    applyTail,
    fillTail,
    onTailAdopted,
    getChatTail,
    onTailSessionEvent,
  }
}
