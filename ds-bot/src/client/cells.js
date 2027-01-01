import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MarkdownText } from './dsh-primitives.js'
import { dayLabel, contentText, stripHeader, stripToolCallTags, isHiddenTurn, isRelayContext, relaysBefore, relayPart, commRunFromIndex, commRunIndex, reminderPrompts, isScheduleChangeText, elapsedLabel, clockLabel, SELF_START_ROLES, selfStartLabel } from './text.js'
import { sessionEventMessageId } from './message-jump.js'
import { BotMark } from './mark.js'
import { CellEmpty } from './cell-empty.js'
import { SettledQuestion } from './questions.js'
import { AnsweredReply, ClosedView, TranscriptView } from './widget-cell.js'
import { localeKey, mdLabels, t } from './i18n.js'
import { call } from './api.js'
import { turnReasoning, turnActivity, thinkingStep, opensReply, stepLiveActivity } from './turn-reasoning.js'
import { presentedFiles } from '../shared/presented-files.js'
import { isWorkerResultSource } from '../shared/worker-source.js'
import { FOLD_HUGE, stripLongNote } from './fold.js'
import { useSessionMentions } from './session-mentions.js'
import { consumeEarlierPages, peekEarlierPage, peekEarlierPages, primeEarlierPage, primeEarlierPages } from './earlier-cache.js'
import { CARD_TOOLS, EVENT_TOOLS, compactChatRows, isCua as isComputerCall, walkCalls } from './transcript-compaction.js'
import { EventGroup, RelayEvent } from './transcript-grouping.js'
import { measureScrollFade } from './ui/scroll-fade-measure.js'
import { BtwCardView } from './btw.js'
import { partIndexOf, withBtwRows } from './btw-model.js'
import { EarlierUserAttachments, PresentedFiles } from './user-message.js'
import { botReactionIdentity, postReactionIdentity } from './reaction-key.js'
import { layoutOf, thinkingShown } from './themes.js'
import { lruGet, lruSet, memo, useRosterPick } from './memo.js'
import { wrapCellBoundary } from './error-boundary.js'
import {
  Bubbles,
  EarlierUser,
  EventLine,
  GroupEvent,
  GroupMessage,
  PHRASES,
  ReadAloudButton,
  Shimmer,
  claimLines,
  countBubbleTexts,
  eventText,
  localActivityNote,
  sameMentionBots,
  sameStringList,
  syncGroupChains,
  toolActivity,
  useLiveNote,
  workPhrase,
} from './cells-parts.js'

export {
  Bubbles,
  EarlierUser,
  EventLine,
  GroupEvent,
  GroupMessage,
  PHRASES,
  ReadAloudButton,
  Shimmer,
  claimLines,
  clockLabel,
  eventText,
  localActivityNote,
  syncGroupChains,
  toolActivity,
  useLiveNote,
  workPhrase,
}
export { ToolCell, TOOL_ROSTER_FIELDS } from './tool-cell.js'

// -------------------------------------------------------------------------
// Chat cells


const ASSISTANT_ROSTER_FIELDS = ['bots', 'byId', 'roomsById', 'exchangeTurns', 'prefs']
const TRIGGER_ROSTER_FIELDS = ['bots', 'byId', 'roomsById', 'exchangeTurns', 'prefs', 'closedCards', 'closedCardSeqs']

// A Turn's settled thinking time, keyed per turn and refreshed as settled steps grow.
const MAX_THINKING_TIMES = 500
export const thinkingTimes = new Map()
function useThinkingMs({ sessionId, turn, settledSteps, skip }) {
  const key = `${sessionId}:${turn}`
  const initial = thinkingTimes.get(key)
  const [ms, setMs] = useState(() => (initial?.steps === settledSteps ? initial.ms : undefined))
  useEffect(() => {
    const cached = lruGet(thinkingTimes, key)
    if (skip) { setMs(cached?.steps === settledSteps ? cached.ms : undefined); return undefined }
    if (cached !== undefined && cached.steps === settledSteps) { setMs(cached.ms); return undefined }
    const control = new AbortController()
    call('thinking', { sessionId, turn }, control.signal)
      .then((value) => {
        lruSet(thinkingTimes, key, { steps: settledSteps, ms: value?.ms }, MAX_THINKING_TIMES)
        setMs(value?.ms)
      })
      .catch(() => {})
    return () => control.abort()
  }, [key, settledSteps, skip])
  return ms
}

// The row starts closed. Few readers go through a whole chain of thought, so when opened
// it shows the last lines and the box scrolls for the rest. It stays at the end as later
// steps add reasoning, unless the reader has scrolled up. While a step of the turn is
// thinking the row shows immediately and ticks (`at` backs the live clock so it counts
// the settled steps too); settled, it shows the turn's exact thinking time if known.
// A live turn's row moves to the step that reasons now, so whether the reader opened it
// and where they scrolled is kept per turn (`viewKey`), not per row.
// Extracts the first visible line of the latest reasoning paragraph in O(|last paragraph|)
// by scanning lines backwards instead of splitting the entire chain-of-thought on every token.
export function thinkingPreviewLine(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  let end = text.length
  let candidate = ''
  while (end > 0) {
    const nl = text.lastIndexOf('\n', end - 1)
    const rawLine = text.slice(nl + 1, end)
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const isBlankSep = /^[ \t]*$/.test(line)
    if (isBlankSep) {
      if (candidate !== '') break
    } else {
      const trimmed = line.trim()
      if (trimmed !== '') candidate = trimmed
    }
    end = nl
  }
  if (candidate === '') return ''
  return candidate
    .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const MAX_ROW_VIEWS = 200
export const rowViews = new Map()
function useDisclosureBox(viewKey, contentDep) {
  const box = useRef(null)
  const view = useRef(lruGet(rowViews, viewKey))
  const atEnd = useRef(view.current?.atEnd ?? true)
  const [open, setOpen] = useState(view.current?.open ?? false)
  const [fade, setFade] = useState(undefined)
  const remember = patch => { if (viewKey !== undefined) lruSet(rowViews, viewKey, { ...rowViews.get(viewKey), ...patch }, MAX_ROW_VIEWS) }
  const measure = () => {
    const el = box.current
    if (!el) return
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 2
    remember({ atEnd: atEnd.current, top: el.scrollTop })
    setFade(measureScrollFade(el, 'y', 2) || undefined)
  }
  const toggle = event => {
    const next = event.currentTarget.open
    if (next) atEnd.current = true
    remember({ open: next })
    setOpen(next)
  }
  useLayoutEffect(() => {
    if (!open) return
    const el = box.current
    if (!el) return
    const restore = view.current
    view.current = undefined
    if (atEnd.current) el.scrollTop = el.scrollHeight
    else if (restore?.top !== undefined) el.scrollTop = restore.top
    measure()
  }, [contentDep, open])
  return { box, open, fade, measure, toggle }
}
export function ThinkingRow({ text, live, at, ms, viewKey, textInteractionSource, dataAttrs = null }) {
  const { box, open, fade, measure, toggle } = useDisclosureBox(viewKey, text)
  const title = live ? t('Thinking') : t('Thought it through')
  const safeText = typeof text === 'string' ? text : ''
  return h('details', { className: 'bt-think', open, onToggle: toggle, ...dataAttrs },
    h('summary', null, title,
      live && at !== undefined ? h(Elapsed, { at, className: 'bt-think-time' }) : null,
      !live && ms !== undefined ? h('span', { className: 'bt-think-time' }, `· ${elapsedLabel(Math.max(1000, ms))}`) : null),
    h('div', { ref: box, className: 'bt-think-text', role: 'region', 'aria-label': title, tabIndex: 0, 'data-fade': fade, 'data-text-interaction-source': textInteractionSource && !live ? '' : undefined, onScroll: measure },
      open && safeText !== '' ? h(MarkdownText, { text: safeText, streaming: live, labels: mdLabels(), variant: 'compact' }) : null))
}

// Local-agent CLI actions for a Turn, collapsed by default under the same quiet
// disclosure styling as ThinkingRow so raw CLI steps never flood the chat.
export function AgentActivityRow({ lines, viewKey, dataAttrs = null }) {
  const signature = lines.join('\n')
  const { box, open, fade, measure, toggle } = useDisclosureBox(viewKey, signature)
  const title = lines.length === 1 ? t('1 action') : t('{count} actions', { count: lines.length })
  return h('details', { className: 'bt-think bt-agent-acts', open, onToggle: toggle, ...dataAttrs },
    h('summary', null, title),
    h('div', { ref: box, className: 'bt-think-text bt-agent-activity', role: 'region', 'aria-label': title, tabIndex: 0, 'data-fade': fade, onScroll: measure },
      lines.map((line, index) => h('div', { key: index, className: 'bt-agent-act', title: line },
        h('span', { className: 'bt-agent-act-mark', 'aria-hidden': true }),
        h('span', { className: 'bt-agent-act-text' }, activityParts(line))))))
}

// The files a finished turn changed or delivered, linked from inline code in its
// reply as in DSH's own chat. DSH resolves them for the step that closes the turn.
function useFileMentions({ node, openFile, fileMentions, useTurnData }) {
  const tail = useTurnData?.('turn-tail')
  const location = node.location
  const turn = location?.kind === 'turn' || location?.kind === 'step' ? location.turn : undefined
  const seq = node.data.finalNode?.seq
  return useMemo(() => {
    if (typeof fileMentions !== 'function' || turn?.status !== 'closed' || seq === undefined) return undefined
    return tail?.closing?.finalNode.seq === seq ? fileMentions({ turn, seq, openFile }) : undefined
  }, [fileMentions, openFile, seq, tail, turn])
}

export function liveThinkingAt({ thinking, ms, turnAt }) {
  if (thinking === undefined) return undefined
  if (typeof thinking.time === 'number' && Number.isFinite(thinking.time) && thinking.time > 0) {
    return thinking.time - (ms ?? 0)
  }
  return typeof turnAt === 'number' && Number.isFinite(turnAt) && turnAt > 0 ? turnAt : undefined
}

export function AssistantCell({ node, groupPart, sessionId, openFile, fileMentions, useTurnData, useRoster, useUi, useWork, useTurnSteps, useTurnContext, actions }) {
  const roster = useRosterPick(useRoster, ASSISTANT_ROSTER_FIELDS)
  const data = node.data
  const steps = useTurnSteps(String(data.turn))
  const contexts = useTurnContext(String(data.turn))
  const mentions = useFileMentions({ node, openFile, fileMentions, useTurnData })
  const hidden = Boolean(roster.roomsById[sessionId]) || isHiddenTurn(roster, sessionId, data.turn)
  const texts = groupPart === 'reasoning' ? [] : data.blocks
    .filter(block => block.kind === 'text')
    .map(block => stripToolCallTags(block.text))
    .filter(text => text.trim() !== '')
  const running = data.status === 'running'
  const mentionRefs = useSessionMentions(sessionId, !running && !hidden && texts.some(text => text.includes('@')) ? data.finalNode?.seq ?? data.seq : undefined)?.assistant
  const textInteractionSource = data.status === 'settled' && data.finalNode?.messageId !== undefined
  const members = steps.length ? steps : [data]
  const shown = thinkingShown(roster.prefs)
  const reasoning = groupPart === 'response' || !shown ? '' : turnReasoning(steps, data)
  const activity = groupPart === 'response' || !shown ? [] : turnActivity(steps, data)
  const liveActivity = groupPart === 'response' || !running ? undefined : stepLiveActivity(data)
  // A live step of the same Turn keeps the row ticking even when it sits on an
  // earlier step's cell.
  const thinking = groupPart === 'response' || !shown ? undefined : thinkingStep(members)
  const ms = useThinkingMs({ sessionId, turn: data.turn, settledSteps: members.filter(step => step.status !== 'running').length, skip: hidden || reasoning === '' })
  const serverTurnAt = useWork?.(work => (thinking !== undefined ? work?.turns?.[sessionId] : undefined))
  // A streaming reply stands in for the activity row; an in-flight local-agent
  // action feeds it a quiet status phrase while the transcript stays clean.
  // Steps that launched a local subagent carry text length so ActivityIndicator
  // can tell a silent wait after a handoff line apart from active reply streaming.
  const hasSubagent = running && data.blocks.some(block => block.kind === 'reasoning' && String(block.text ?? '').includes('▸ Subagent'))
  const textLen = hasSubagent ? texts.reduce((sum, text) => sum + text.length, 0) : 0
  useLiveNote(actions, sessionId, `text:${node.key ?? data.seq}`, !hidden && running && texts.length > 0 ? (hasSubagent ? { text: true, len: textLen } : { text: true }) : null)
  useLiveNote(actions, sessionId, `agent:${node.key ?? data.seq}`, !hidden && liveActivity !== undefined ? localActivityNote(liveActivity) : null)
  if (hidden) return h(CellEmpty)
  // A relay spliced mid-turn is a 'context' node, hidden from the chat flow on
  // DSH 0.2; the step that answers it shows the event line where it was read,
  // once, in the step's first cell.
  const relays = relayPart(data, groupPart) ? relaysBefore(contexts, steps, data) : []
  if (texts.length === 0 && !reasoning && relays.length === 0 && activity.length === 0) return h(CellEmpty)
  const selfId = roster.byId[sessionId]?.id ?? sessionId
  // The flat layout heads a reply with who speaks, once per Turn: in the step that opens
  // it, in that step's reasoning part when the reasoning or collapsed actions show there.
  const speaker = layoutOf(roster.prefs) === 'flat' ? roster.byId[sessionId] : undefined
  const hasLeadingThought = shown && (turnReasoning(steps, data) !== '' || turnActivity(steps, data).length > 0)
  const head = speaker !== undefined && opensReply(steps, data, shown)
    && (reasoning !== '' || activity.length > 0 || (texts.length > 0 && !(groupPart === 'response' && hasLeadingThought)))
  return h(Fragment, null,
    relays.map(relay => {
      const source = relay.source
      const sender = roster.byId[source.senderSessionId] ?? { id: source.senderSessionId, name: source.senderName ?? t('a Bot'), color: 'gray' }
      return h(EventLine, {
        key: relay.seq,
        prefix: source.role === 'stopped' ? t('Stopped by')
          : source.role === 'cancelled' ? t('Cancelled by')
            : source.role === 'note' ? t('Note from')
              : source.role === 'ask_back' ? t('Question from')
                : source.role === 'answer' ? t('Answer from')
                  : source.role === 'reply' ? t('Reply from') : t('Message from'),
        bots: [sender],
        onOpen: () => { if (sender.id) actions.openExchange(selfId, sender.id) },
        whole: true,
      })
    }),
    head ? h(SpeakerHead, { bot: speaker, time: data.time }) : null,
    activity.length ? h(AgentActivityRow, { lines: activity, viewKey: `act:${sessionId}:${data.turn}` }) : null,
    reasoning ? h(ThinkingRow, {
      text: reasoning, live: thinking !== undefined, viewKey: `${sessionId}:${data.turn}`, textInteractionSource,
      // The live clock counts the settled steps too: backing `at` by the settled
      // time makes one Elapsed show settled + running.
      ...(thinking !== undefined ? { at: liveThinkingAt({ thinking, ms, turnAt: serverTurnAt }) } : { ms }),
    }) : null,
    texts.length ? (() => {
      const eventSeq = data.finalNode?.seq ?? data.seq
      const reactionId = running
        ? null
        : botReactionIdentity({
          partSessionId: sessionId,
          sessionId,
          roster,
          seq: eventSeq,
          turn: data.turn,
          step: data.step,
          time: data.time,
          nodeKey: node.key,
        })
      return h(Bubbles, {
        texts,
        roster,
        selfId,
        actions,
        streaming: running,
        sessionId,
        turn: data.turn,
        messageId: sessionEventMessageId(eventSeq),
        msgKey: reactionId?.key,
        legacyMsgKeys: reactionId?.legacy,
        useUi,
        mentions,
        fold: FOLD_HUGE,
        time: speaker === undefined ? data.time : undefined,
        tooltipTime: data.time,
        mentionTime: data.time,
        mentionRefsByText: mentionRefs,
        textInteractionSource,
      })
    })() : null)
}

// `code` in an activity line is the command or path the agent works on.
const activityParts = line => line.split('`').map((part, index) => (index % 2 === 1 ? h('code', { key: index }, part) : part))

// The flat layout's head over a Bot's reply in its own chat: avatar, name, time.
function SpeakerHead({ bot, time }) {
  return h('div', { className: 'bt-group-name', title: Number.isFinite(time) ? clockLabel(time) : undefined },
    h('span', { className: 'bt-lead' }, h(BotMark, { bot, size: 22 })), bot.name)
}

export function PartLine({ time }) {
  return h('div', { className: 'bt-part-line', role: 'separator' }, Number.isFinite(time) ? h('span', null, dayLabel(time)) : null)
}

const scrollParent = (node) => {
  for (let at = node.parentElement; at; at = at.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(at).overflowY)) return at
  }
  return null
}

// Pure helpers for EarlierParts: merging skipped/multi-page earlier responses,
// keeping the closed-card reload key stable across later part switches, and trimming
// orphan part dividers.
export function earlierClosedKey(botParts, sessionId, closedCards, closedCardSeqs) {
  const parts = Array.isArray(botParts) ? botParts : []
  const earlierParts = parts.includes(sessionId) ? parts.slice(0, parts.indexOf(sessionId)) : parts
  return JSON.stringify(earlierParts.map(part => [part, closedCards?.[part] ?? null, closedCardSeqs?.[part] ?? null]).filter(([, byId, exact]) => byId !== null || exact !== null))
}

export function mergeEarlierPage(pages, page, fallbackPartIndex) {
  const incoming = Array.isArray(page.items) ? page.items : []
  const actualPartIndex = Number.isInteger(page.partIndex) ? page.partIndex : fallbackPartIndex
  const next = pages.slice()
  const at = next.findIndex(entry => entry.partIndex === actualPartIndex)
  // The host sends a part's aside cards on every page of that part.
  const btw = Array.isArray(page.btw) ? page.btw : (at >= 0 ? next[at].btw : [])
  if (at >= 0) next[at] = { partIndex: actualPartIndex, items: [...incoming, ...next[at].items], btw }
  else next.push({ partIndex: actualPartIndex, items: incoming, btw })
  next.sort((a, b) => a.partIndex - b.partIndex)
  return next
}

export function earlierItems(pages, { cursor, loading } = {}) {
  const items = []
  for (const page of pages) items.push(...withBtwRows(page.items, page.btw))
  // Drop trailing dividers from empty earlier parts right above the current part's own
  // divider, and drop leading dividers once all earlier history is loaded with nothing above.
  while (items.at(-1)?.kind === 'divider') items.pop()
  if (!cursor && !loading) {
    while (items[0]?.kind === 'divider') items.shift()
  }
  return { items, hasContent: items.some(item => item.kind !== 'divider') }
}

// Pure helpers for a jump steering earlier-part paging: does one page hold the target,
// and what should the steering effect do with the state it sees.
export function earlierJumpHit(items, messageId) {
  if (typeof messageId !== 'string' || messageId === '') return false
  return (items ?? []).some(item => item?.kind === 'post'
    && (item.messageId === messageId || (Array.isArray(item.messageIds) && item.messageIds.includes(messageId))))
}

const EARLIER_JUMP_MAX_PAGES = 20

export function earlierJumpStep(view, { messageId, pages, retried }) {
  if (view.loading === true) return 'wait'
  if (view.pages.some(page => earlierJumpHit(page.items, messageId))) return 'hit'
  if (view.failed === true) return retried ? 'error' : 'retry'
  if (view.cursor == null) return 'done'
  if (pages >= EARLIER_JUMP_MAX_PAGES) return 'capped'
  return 'page'
}

export { peekEarlierPage, peekEarlierPages, primeEarlierPage, primeEarlierPages }

function viewFromPrimed(sessionId, entries, partIndexFor) {
  let pages = []
  let startedAt = null
  let cursor
  for (const item of entries) {
    const page = item?.page ?? item
    if (!page) continue
    pages = mergeEarlierPage(pages, page, partIndexFor(item?.cursorUsed))
    if (startedAt === null && page.startedAt !== undefined && page.startedAt !== null) startedAt = page.startedAt
    cursor = page.cursor
  }
  return { sessionId, pages, cursor, loading: false, failed: false, startedAt }
}

export const MAX_EARLIER_EMPTY_AUTO_PAGES = 8

function earlierCursorKey(cursor) {
  if (!cursor) return null
  if (typeof cursor !== 'object') return String(cursor)
  if (Number.isInteger(cursor.part)) {
    return `${cursor.part}:${Number.isInteger(cursor.beforeSeq) ? cursor.beforeSeq : 'start'}`
  }
  try { return JSON.stringify(cursor) } catch { return null }
}

// The earlier parts of a Bot's own chat, above its current part as one conversation.
// Pages load from the host as the user scrolls up; a thin line marks where each
// part begins, the last one where the current part begins.
export function EarlierParts({ sessionId, roster, actions, openFile, useUi, scrollRoot = null, renderUserAttachments, renderUserText, renderDeliverables, wrapBotReply, restoreRef = null, onRestoreState = null, onProgrammaticScroll = null }) {
  const bot = roster.byId[sessionId]
  const room = roster.roomsById[sessionId]
  const closedEarlier = earlierClosedKey(bot?.parts, sessionId, roster.closedCards, roster.closedCardSeqs)
  const ownerId = bot?.id ?? room?.id ?? null
  // The DSH node opener is scoped to the current part. Use a session-aware opener
  // when available, or download from the archived event directly.
  const renderFiles = renderDeliverables ?? (bot !== undefined && room === undefined
    ? row => h(PresentedFiles, {
      actions,
      files: (Array.isArray(row.files) ? row.files : [])
        .filter(file => typeof file?.path === 'string' && file.path.trim() !== '')
        .map(file => ({ ...file, sessionId: row.sessionId ?? sessionId, seq: row.seq })),
    })
    : undefined)
  const includeDeliverables = typeof renderFiles === 'function'
  const partIndexFor = (cursor) => {
    const owner = bot ?? (room === undefined ? undefined : { parts: room.ownParts, sessionId: room.sessionId })
    return partIndexOf(owner, sessionId, cursor)
  }
  const initialPrimed = useRef(undefined)
  if (initialPrimed.current === undefined) initialPrimed.current = peekEarlierPages(sessionId)
  const [view, setView] = useState(() => {
    const entries = initialPrimed.current
    if (!entries) return { sessionId, pages: [], cursor: undefined, loading: true, failed: false, startedAt: null }
    return viewFromPrimed(sessionId, entries, partIndexFor)
  })
  const top = useRef(null)
  const busy = useRef(false)
  const generation = useRef(0)
  const restore = useRef(null)
  const autoScan = useRef({ empty: 0, tried: new Set() })
  const prevOwnerRef = useRef(null)
  const prevSessionRef = useRef(sessionId)
  const prevClosedRef = useRef(closedEarlier)
  const hasPagesRef = useRef(false)
  hasPagesRef.current = view.pages.length > 0
  const consumedPrimeKeyRef = useRef(initialPrimed.current ? `${sessionId}:${closedEarlier}` : '')
  // Synchronously adopt preloaded earlier pages when the same-Bot session rolls over
  // while EarlierParts stays mounted, preventing even a single frame of stale/missing history.
  if (view.sessionId !== sessionId) {
    const primed = peekEarlierPages(sessionId)
    if (primed) {
      consumedPrimeKeyRef.current = `${sessionId}:${closedEarlier}`
      setView(viewFromPrimed(sessionId, primed, partIndexFor))
    }
  }
  const load = (cursor, { replace = false, silent = false, auto = false } = {}) => {
    if (busy.current) return
    const mine = generation.current
    // The host numbers a page by the same part index: cursor.part, or the part
    // before this one. A group's own Session chains `room.ownParts` + `sessionId`.
    const partIndex = partIndexFor(cursor)
    if (!auto) autoScan.current = { empty: 0, tried: new Set() }
    busy.current = true
    if (!silent) setView(current => ({ ...current, loading: true, failed: false }))
    actions.earlier(sessionId, cursor, includeDeliverables).then((page) => {
      if (mine !== generation.current) return
      busy.current = false
      const hasVisible = (Array.isArray(page?.items) && page.items.some(item => item?.kind !== 'divider'))
        || (Array.isArray(page?.btw) && page.btw.length > 0)
      if (auto) {
        if (hasVisible) autoScan.current.empty = 0
        else autoScan.current.empty += 1
      }
      // The chat's scroller does not anchor content prepended above the viewport,
      // so the page keeps its distance from the end by hand.
      const scroller = top.current && scrollParent(top.current)
      if (scroller && !replace) restore.current = { scroller, fromEnd: scroller.scrollHeight - scroller.scrollTop }
      setView(current => ({
        sessionId,
        pages: mergeEarlierPage(replace ? [] : current.pages, page, partIndex),
        cursor: page.cursor,
        loading: false,
        failed: false,
        startedAt: page.startedAt ?? (replace ? null : current.startedAt),
      }))
    }, () => {
      if (mine !== generation.current) return
      busy.current = false
      setView(current => ({ ...current, sessionId, loading: false, failed: true }))
    })
  }
  // #3091: a jump into the collapsed earlier parts steers this surface's own paging —
  // the cursor state lives here, so the walk can only happen here. The ui store's
  // `jumpEarlier` names the target line; every terminal verdict goes back through
  // `finishEarlierJump` for the driver's continuation.
  const jumpState = useUi?.(state => state?.jumpEarlier?.sessionId === sessionId && state?.jumpEarlier?.status === 'loading' ? state.jumpEarlier : null) ?? null
  const jumpFor = useRef(null)
  const jumpPages = useRef(0)
  const jumpRetried = useRef(false)
  const jumpDoneFor = useRef(null)
  const noteMountedRef = useRef(actions?.noteEarlierMounted)
  noteMountedRef.current = actions?.noteEarlierMounted
  useEffect(() => {
    noteMountedRef.current?.(sessionId, true)
    return () => noteMountedRef.current?.(sessionId, false)
  }, [sessionId])
  useEffect(() => {
    const key = `${sessionId}:${closedEarlier}`
    const sameOwner = ownerId !== null && prevOwnerRef.current === ownerId
    const sameSession = prevSessionRef.current === sessionId
    const closedChangedSameSession = sameSession && prevClosedRef.current !== closedEarlier
    prevOwnerRef.current = ownerId
    prevSessionRef.current = sessionId
    prevClosedRef.current = closedEarlier
    generation.current += 1
    busy.current = false
    autoScan.current = { empty: 0, tried: new Set() }
    if (consumedPrimeKeyRef.current === key) {
      consumedPrimeKeyRef.current = ''
      consumeEarlierPages(sessionId)
      return () => { generation.current += 1 }
    }
    const primed = !closedChangedSameSession ? peekEarlierPages(sessionId) : null
    if (primed) {
      consumeEarlierPages(sessionId)
      setView(viewFromPrimed(sessionId, primed, partIndexFor))
      return () => { generation.current += 1 }
    }
    if (sameOwner && hasPagesRef.current) {
      // Keep the previous segment's rendered history on screen until the new segment's
      // earlier page arrives, so same-Bot part rollovers never flash blank or show a loader.
      load(undefined, { replace: true, silent: true })
      return () => { generation.current += 1 }
    }
    setView({ sessionId, pages: [], cursor: undefined, loading: true, failed: false, startedAt: null })
    load(undefined)
    return () => { generation.current += 1 }
  }, [sessionId, closedEarlier, includeDeliverables])
  // Runs AFTER the history reset effect and gates on both
  // `view.sessionId === sessionId` and `!busy.current` so switching chats or silently
  // rolling over to a new part never lets stale previous-session `view` trigger a false
  // 'done' verdict before the new session's first page loads.
  useEffect(() => {
    if (jumpState === null || jumpDoneFor.current === jumpState) return undefined
    if (view.sessionId !== sessionId || busy.current) return undefined
    if (jumpFor.current !== jumpState) {
      jumpFor.current = jumpState
      jumpPages.current = 0
      jumpRetried.current = false
    }
    const step = earlierJumpStep(view, { messageId: jumpState.messageId, pages: jumpPages.current, retried: jumpRetried.current })
    if (step === 'page') {
      jumpPages.current += 1
      load(view.cursor)
    } else if (step === 'retry') {
      jumpRetried.current = true
      jumpPages.current += 1
      const retryCursor = view.cursor
      const timer = setTimeout(() => load(retryCursor), 1000)
      return () => clearTimeout(timer)
    } else if (step === 'hit') {
      jumpDoneFor.current = jumpState
    } else if (step === 'done' || step === 'error' || step === 'capped') {
      jumpDoneFor.current = jumpState
      actions.finishEarlierJump?.(step === 'error' ? 'error' : step === 'capped' ? 'limited' : 'done', jumpState.id)
    }
    // 'hit' stops steering silently: the row mounts with the loaded page and the DOM
    // driver highlights it. 'capped' explicitly signals 'limited' so the driver reports
    // the "further back" hint immediately instead of waiting for maxDurationMs.
    return undefined
  }, [jumpState, view, sessionId])
  const onProgrammaticScrollRef = useRef(onProgrammaticScroll)
  onProgrammaticScrollRef.current = onProgrammaticScroll
  useLayoutEffect(() => {
    const pending = restore.current
    restore.current = null
    if (pending) {
      const beforeTop = pending.scroller.scrollTop
      pending.scroller.scrollTop = pending.scroller.scrollHeight - pending.fromEnd
      const applied = pending.scroller.scrollTop - beforeTop
      if (applied !== 0) onProgrammaticScrollRef.current?.(applied)
    }
  }, [view.pages])
  useEffect(() => {
    const node = top.current
    const key = earlierCursorKey(view.cursor)
    if (!node || view.loading || view.failed || !view.cursor || key === null || typeof IntersectionObserver !== 'function') return undefined
    if (autoScan.current.empty >= MAX_EARLIER_EMPTY_AUTO_PAGES || autoScan.current.tried.has(key)) return undefined
    const observer = new IntersectionObserver((entries) => {
      if (autoScan.current.empty >= MAX_EARLIER_EMPTY_AUTO_PAGES || autoScan.current.tried.has(key)) return
      if (entries.some(entry => entry.isIntersecting)) {
        autoScan.current.tried.add(key)
        load(view.cursor, { auto: true })
      }
    }, { root: scrollParent(node) ?? scrollRoot, rootMargin: '600px 0px 0px 0px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [view.cursor, view.loading, view.failed, scrollRoot])
  const removeBtw = useCallback(cardId => setView(current => ({
    ...current,
    pages: current.pages.map(page => ({ ...page, btw: page.btw.filter(card => card?.id !== cardId) })),
  })), [])
  const viewRef = useRef(view)
  viewRef.current = view
  const loadRef = useRef(load)
  loadRef.current = load
  if (restoreRef) {
    restoreRef.current = {
      sessionId,
      loading: view.loading || view.sessionId !== sessionId,
      failed: view.failed && view.sessionId === sessionId,
      hasMore: view.sessionId === sessionId && Boolean(view.cursor),
      isBusy: () => busy.current,
      loadMore: () => {
        const cur = viewRef.current
        if (busy.current || cur.sessionId !== sessionId || cur.loading || cur.failed || !cur.cursor) return false
        loadRef.current(cur.cursor)
        return true
      },
    }
  }
  useEffect(() => {
    if (typeof onRestoreState === 'function') {
      onRestoreState({
        sessionId,
        loading: view.loading || view.sessionId !== sessionId,
        failed: view.failed && view.sessionId === sessionId,
        hasMore: view.sessionId === sessionId && Boolean(view.cursor),
      })
    }
  }, [sessionId, view.sessionId, view.loading, view.failed, view.cursor, view.pages, onRestoreState])
  useEffect(() => () => {
    if (restoreRef?.current?.sessionId === sessionId) restoreRef.current = null
  }, [sessionId, restoreRef])
  const { items, hasContent } = earlierItems(view.pages, view)
  return h('div', { className: 'bt-earlier', role: 'feed', 'aria-label': t('Earlier messages'), 'aria-busy': view.loading },
    h('div', { ref: top, className: 'bt-earlier-top' },
      view.loading ? h(Shimmer, null, t('Loading earlier messages…'))
        : view.failed ? h('button', { type: 'button', className: 'bt-soft', onClick: () => load(view.cursor) }, t('Couldn’t load earlier messages · Retry'))
          : view.cursor ? h('button', { type: 'button', className: 'bt-soft', onClick: () => load(view.cursor) }, t('Load earlier')) : null),
    h(ChatRows, { items, sessionId, roster, actions, useUi, openFile, onBtwDelete: removeBtw, renderUserAttachments, renderUserText, renderDeliverables: renderFiles, wrapBotReply }),
    hasContent ? h(PartLine, { time: view.startedAt }) : null)
}

// A Bot chat's entries as the host lists them (the `earlier` and `chat` endpoints): the
// Bot's messages in a row are one block, and a thin line marks where a part begins.
// `clock` adds the time separators: one above the first entry, and one after each pause.
const NOOP_UI = () => undefined

function safeKeyPart(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return `${value}`
  return ''
}

function stableChatRowBaseKey(row) {
  if (row === null || row === undefined || typeof row !== 'object') return 'row:'
  const segId = safeKeyPart(row.sessionId)
  const seg = segId !== '' ? `${segId}:` : ''
  const kind = safeKeyPart(row.kind) || 'row'
  // A sent message keeps its row from the moment it is drawn until the group has it.
  const requestId = row.kind === 'user' ? safeKeyPart(row.requestId) : ''
  if (requestId !== '') return `${seg}user:rpc:${requestId}`
  const id = safeKeyPart(row.id)
  if (id !== '') return `${seg}${kind}:id:${id}`
  switch (row.kind) {
    case 'post': return `${seg}post:${safeKeyPart(row.seq) || safeKeyPart(row.time)}:${safeKeyPart(row.botId)}`
    case 'view': return `${seg}view:${safeKeyPart(row.callId) || safeKeyPart(row.time)}`
    case 'btw': return `${seg}btw:${safeKeyPart(row.card?.id) || safeKeyPart(row.time)}`
    case 'divider': return `${seg}divider:${safeKeyPart(row.time)}`
    case 'bot': return `${seg}bot:${safeKeyPart(row.seq) || safeKeyPart(row.time)}`
    case 'relay': return `${seg}relay:${safeKeyPart(row.reply?.botId)}:${safeKeyPart(row.reply?.kind)}:${safeKeyPart(row.time) || safeKeyPart(row.reply?.time)}`
    case 'event': return `${seg}event:${safeKeyPart(row.role)}:${safeKeyPart(row.botId) || safeKeyPart(row.roomId)}:${safeKeyPart(row.time)}`
    case 'event-group': return `${seg}event-group:${stableChatRowBaseKey(row.items?.[0])}`
    case 'user': return `${seg}user:${safeKeyPart(row.seq) || safeKeyPart(row.time)}`
    default: return `${seg}${kind}:${safeKeyPart(row.seq) || safeKeyPart(row.time)}`
  }
}

const sameLegacyKeyList = (a, b) => {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}
const sameGroupMessageProps = (a, b) => a.bot === b.bot
  && a.text === b.text
  && a.texts === b.texts
  && a.files === b.files
  && a.openFile === b.openFile
  && a.room === b.room
  && a.sessionId === b.sessionId
  && a.actions === b.actions
  && a.msgKey === b.msgKey
  && sameLegacyKeyList(a.legacyMsgKeys, b.legacyMsgKeys)
  && a.time === b.time
  && a.duration === b.duration
  && a.claims === b.claims
  && a.changes === b.changes
  && a.useUi === b.useUi
  && a.whole === b.whole
  && a.locale === b.locale
  && a.anchorSessionId === b.anchorSessionId
  && a.turn === b.turn
  && a.messageId === b.messageId
  && a.messageIds === b.messageIds
  && a.mentionRefs === b.mentionRefs
  && a.mentionRefsByText === b.mentionRefsByText
  && a.mentionTimesByText === b.mentionTimesByText
  && layoutOf(a.roster?.prefs) === layoutOf(b.roster?.prefs)
  && sameMentionBots(a.roster?.bots, b.roster?.bots)
const MemoEarlierUser = memo(EarlierUser, undefined, 'EarlierUser')
const MemoGroupMessage = memo(GroupMessage, sameGroupMessageProps, 'GroupMessage')
const MemoGroupPostRow = memo(function GroupPostRow({ row, sessionId, roster, actions, useUi, hasUi, claimedPostKeys, openFile, locale }) {
  const partSessionId = row.sessionId ?? sessionId
  const poster = roster?.byId?.[row.botId] ?? stableFallbackBot(row, row.botId, row.name ?? t('a Bot'), row.color ?? 'gray')
  const reactionId = hasUi
    ? postReactionIdentity({
      partSessionId,
      sessionId,
      roster,
      seq: row.seq,
      callId: row.callId,
      index: row.relayIndex,
      messageId: row.messageId,
      time: row.time,
      claimedKeys: claimedPostKeys,
    })
    : null
  return h(MemoGroupMessage, {
    bot: poster,
    text: row.file ? stripLongNote(row.text) : row.text,
    texts: row.texts,
    files: row.presented ?? row.files,
    openFile,
    room: roster?.roomsById?.[sessionId],
    sessionId,
    roster,
    actions,
    msgKey: reactionId?.key,
    legacyMsgKeys: reactionId?.legacy,
    time: row.time,
    duration: row.duration,
    claims: row.claims,
    changes: row.changes,
    useUi: hasUi ? useUi : undefined,
    whole: stableWhole(row, actions),
    locale,
    anchorSessionId: row.sessionId ?? sessionId,
    turn: row.turn,
    messageId: row.messageId,
    messageIds: row.messageIds,
    mentionRefs: row.mentionRefs,
    mentionRefsByText: row.mentionRefsByText,
    mentionTimesByText: row.mentionTimesByText,
  })
}, undefined, 'GroupPostRow')
const MemoPartLine = memo(PartLine, undefined, 'PartLine')
const MemoEventLine = memo(EventLine, undefined, 'EventLine')
const MemoGroupEvent = memo(GroupEvent, undefined, 'GroupEvent')
const MemoBubbles = memo(Bubbles, undefined, 'Bubbles')
const MemoRelayEvent = memo(RelayEvent, undefined, 'RelayEvent')

// Stable per-row caches so fallback objects (`poster`, `whole`, `args`) keep exact
// references across appends/prepends and allow `React.memo` to bail out on unchanged rows.
const fallbackBotCache = new WeakMap()
const wholeLoaderCache = new WeakMap()

function stableFallbackBot(row, id, name, color) {
  let cached = fallbackBotCache.get(row)
  if (!cached || cached.id !== id || cached.name !== name || cached.color !== color) {
    cached = { id, name, color }
    fallbackBotCache.set(row, cached)
  }
  return cached
}

function stableWhole(row, actions) {
  if (!row.file) return undefined
  let cached = wholeLoaderCache.get(row)
  if (!cached || cached.file !== row.file || cached.length !== row.length || cached.displayLength !== row.displayLength || cached.actions !== actions) {
    cached = {
      file: row.file,
      length: row.length,
      displayLength: row.displayLength,
      actions,
      value: {
        length: row.length,
        ...(Number.isFinite(row.displayLength) ? { displayLength: row.displayLength } : {}),
        load: () => actions.fileText(row.file),
        mentionRefs: row.wholePostMentionRefs,
      },
    }
    wholeLoaderCache.set(row, cached)
  }
  return cached.value
}

const eventBotsCache = new WeakMap()
const stableEventBots = (row, other) => {
  let cached = eventBotsCache.get(row)
  if (!cached || cached.other !== other) {
    cached = { other, value: [other] }
    eventBotsCache.set(row, cached)
  }
  return cached.value
}

const eventOpenCache = new WeakMap()
const stableEventOpen = (row, selfId, otherId, actions) => {
  let cached = eventOpenCache.get(row)
  if (!cached || cached.selfId !== selfId || cached.otherId !== otherId || cached.actions !== actions) {
    cached = { selfId, otherId, actions, value: () => { if (selfId && otherId) actions.openExchange(selfId, otherId) } }
    eventOpenCache.set(row, cached)
  }
  return cached.value
}

// `useUi` gives a block its reactions and its Reply tool.
// Each row component is individually memoized with stable keys and stable props so
// appending a new group message (or prepending an earlier page) skips unchanged rows.
function chatRow(row, key, { sessionId, selfId, roster, actions, useUi, hasUi, claimedPostKeys, showSpeaker = true, openFile, onBtwDelete, renderUserAttachments, renderUserText, renderDeliverables, wrapBotReply, locale }) {
  if (!row || typeof row !== 'object') return null
  const cardBoundary = (name, element) => wrapCellBoundary(element, {
    key,
    name,
    resetKey: `${sessionId ?? ''}:${key}`,
    actions,
  })
  switch (row.kind) {
    case 'deliverables': return h(Fragment, { key }, renderDeliverables?.(row))
    case 'divider': return h(MemoPartLine, { key, time: row.time, locale })
    case 'user': return h(MemoEarlierUser, { key, row, sessionId, roster, actions, renderUserAttachments, renderUserText, locale })
    case 'answer': return cardBoundary('answer', h(AnsweredReply, { key, node: { data: row } }))
    // A question or view card closed without an answer on it.
    case 'closed': return cardBoundary('closed', row.view === undefined
      ? h('div', { key, className: 'bt-q-inline' }, h(SettledQuestion, { question: row.question, closed: row.closed }))
      : h(ClosedView, { key, title: row.title, view: row.view, closed: row.closed, sessionId: row.sessionId ?? sessionId }))
    // A display-only view replays from the blueprint the host kept on the call.
    case 'view': return cardBoundary('view', h(TranscriptView, { key, title: row.title, view: row.view, sessionId: row.sessionId ?? sessionId }))
    case 'bot': {
      const partSessionId = row.sessionId ?? sessionId
      const reactionId = hasUi
        ? botReactionIdentity({
          partSessionId,
          sessionId,
          roster,
          seq: row.seq,
          turn: row.turn,
          step: row.step,
          time: row.time,
          legacyRun: row.legacyRun,
        })
        : null
      // Keep `sessionId` pointed at the active chat so Reply quotes into the live composer,
      // while `msgKey` & `anchorSessionId` stay scoped to `partSessionId` across rollovers.
      const flatLayout = layoutOf(roster?.prefs) === 'flat'
      const bubbles = h(MemoBubbles, {
        key,
        texts: Array.isArray(row.texts) ? row.texts : [],
        roster,
        selfId,
        actions,
        sessionId: hasUi ? sessionId : undefined,
        anchorSessionId: partSessionId,
        turn: row.turn,
        messageId: sessionEventMessageId(row.seq),
        msgKey: reactionId?.key,
        legacyMsgKeys: reactionId?.legacy,
        useUi: hasUi ? useUi : undefined,
        fold: FOLD_HUGE,
        time: flatLayout ? undefined : row.time,
        tooltipTime: row.time,
        mentionTime: row.time,
        mentionRefsByText: row.mentionRefsByText,
        textInteractionSource: true,
        locale,
      })
      const speaker = showSpeaker && flatLayout ? roster?.byId?.[selfId] : undefined
      const reply = speaker ? h(Fragment, { key }, h(SpeakerHead, { bot: speaker, time: row.time }), bubbles) : bubbles
      return wrapBotReply ? wrapBotReply(reply, partSessionId, key) : reply
    }
    case 'btw': return cardBoundary('btw', h(BtwCardView, { key, card: row.card, sessionId, actions, onDeleted: onBtwDelete }))
    case 'post':
      // A member's message in a group's earlier part, as the live row shows it.
      // Preprocess and render inside the card boundary child so malformed fields
      // (null text, throwing getters, bad files/claims) stay isolated to this row.
      return cardBoundary('post', h(MemoGroupPostRow, {
        key,
        row,
        sessionId,
        roster,
        actions,
        useUi,
        hasUi,
        claimedPostKeys,
        openFile,
        locale,
      }))
    case 'relay': {
      // A round notice from a group_relay result on an earlier part, the row the
      // live chat draws for it.
      const reply = row.reply
      if (!reply || typeof reply !== 'object') return null
      const speaker = roster?.byId?.[reply.botId] ?? stableFallbackBot(row, reply.botId, reply.name ?? t('a Bot'), reply.color ?? 'gray')
      return h(MemoRelayEvent, { key, reply, bot: speaker, roster: reply.kind === 'worker' ? roster : undefined, sessionId, actions, locale })
    }
    case 'event-group': {
      const items = Array.isArray(row.items) ? row.items : []
      const partSessionId = row.sessionId ?? items[0]?.sessionId ?? sessionId
      const innerProps = { sessionId, selfId, roster, actions, useUi, hasUi, claimedPostKeys, showSpeaker, openFile, onBtwDelete, renderUserAttachments, renderUserText, renderDeliverables, wrapBotReply, locale }
      return h(EventGroup, {
        key,
        groupKey: `${sessionId}:${key}`,
        items,
        roster,
        sessionId,
        actions,
        align: roster?.roomsById?.[sessionId] ? 'center' : 'start',
        dataAttrs: partSessionId ? { 'data-bt-row-session': partSessionId } : null,
      },
      items.map((item, idx) => chatRow(item, `${key}:${idx}:${stableChatRowBaseKey(item)}`, innerProps)))
    }
    case 'event': {
      if (row.role === 'report') return h(MemoGroupEvent, { key, prefix: t('Replies from'), room: roster?.roomsById?.[row.roomId], name: t('a group chat'), roster, actions, locale })
      const other = roster?.byId?.[row.botId] ?? stableFallbackBot(row, row.botId, row.name ?? t('a Bot'), 'gray')
      const prefix = {
        stopped: t('Stopped by'),
        cancelled: t('Cancelled by'),
        note: t('Note from'),
        ask_back: t('Question from'),
        answer: t('Answer from'),
        reply: t('Reply from'),
      }[row.role] ?? t('Message from')
      return h(MemoEventLine, { key, prefix, bots: stableEventBots(row, other), onOpen: stableEventOpen(row, selfId, other.id, actions), whole: true, locale })
    }
    default: return null
  }
}

export function ChatRows({ items, sessionId, roster, actions, useUi = NOOP_UI, clock = false, openFile, onBtwDelete, renderUserAttachments, renderUserText, renderDeliverables, wrapBotReply }) {
  const selfId = roster?.byId?.[sessionId]?.id
  const hasUi = typeof useUi === 'function' && useUi !== NOOP_UI
  const visit = useUi(state => state?.visits?.[sessionId])
  const locale = localeKey()
  // Preserve merged `bot` row object identity across appends/prepends so memoized rows stay hit.
  const botRunCacheRef = useRef(new Map())
  const rows = useMemo(() => {
    const safeItems = Array.isArray(items) ? items : []
    const prevCache = botRunCacheRef.current
    const nextCache = new Map()
    const out = []
    for (let i = 0; i < safeItems.length; i += 1) {
      const item = safeItems[i]
      if (!item || typeof item !== 'object') continue
      const last = out.at(-1)
      if (item.kind === 'divider' && last?.kind === 'divider') {
        // Collapse consecutive dividers from empty parts into one, keeping the latest start time.
        out[out.length - 1] = item
      } else if (item.kind === 'bot') {
        // Collect the full consecutive same-part `bot` span (which pre-migration `ChatRows`
        // rendered as one combined stack under `${sessionId}:${spanStartTime}`), splitting
        // inside by `seq` so each assistant message keeps its live bubble indices and canonical
        // reaction key while preserving offset/count metadata to distribute old reactions.
        const partKey = item.sessionId ?? null
        const spanStartTime = item.time
        const splitRuns = []
        let j = i
        while (j < safeItems.length && safeItems[j]?.kind === 'bot' && (safeItems[j].sessionId ?? null) === partKey) {
          const head = safeItems[j]
          const texts = [head.text]
          const mentionRefs = [head.mentionRefs]
          let end = head.time
          while (
            j + 1 < safeItems.length
            && safeItems[j + 1]?.kind === 'bot'
            && (safeItems[j + 1].sessionId ?? null) === partKey
            && (head.seq !== undefined || safeItems[j + 1].seq !== undefined ? safeItems[j + 1].seq === head.seq : true)
          ) {
            j += 1
            texts.push(safeItems[j].text)
            mentionRefs.push(safeItems[j].mentionRefs)
            end = safeItems[j].time
          }
          splitRuns.push({ head, texts, end, mentionRefs, bubbleCount: countBubbleTexts(texts) })
          j += 1
        }
        i = j - 1

        let sharedSegments = null
        let offsets = null
        if (splitRuns.length > 1 && Number.isFinite(spanStartTime)) {
          offsets = []
          let cursor = 0
          sharedSegments = splitRuns.map((run) => {
            const offset = cursor
            offsets.push(offset)
            cursor += run.bubbleCount
            return {
              ...(run.head.seq !== undefined ? { seq: run.head.seq } : {}),
              ...(run.head.time !== undefined ? { time: run.head.time } : {}),
              offset,
              count: run.bubbleCount,
            }
          })
        }
        const splitSig = sharedSegments
          ? `|split:${spanStartTime}:${sharedSegments.map(seg => `${seg.seq ?? ''}/${seg.time ?? ''}/${seg.offset}/${seg.count}`).join(',')}`
          : ''

        for (let r = 0; r < splitRuns.length; r += 1) {
          const { head, texts, end, bubbleCount, mentionRefs } = splitRuns[r]
          const runKey = `${head.sessionId ?? ''}:${head.id ?? ''}:${head.turn ?? ''}:${head.seq ?? ''}:${head.step ?? ''}:${head.time ?? ''}:${end ?? ''}:${texts.length}${splitSig ? `${splitSig}@${r}` : ''}`
          const cached = prevCache.get(runKey)
          const refsByText = mentionRefs.some(refs => refs !== undefined) ? mentionRefs : undefined
          const same = cached && sameStringList(cached.texts, texts) && sameStringList(cached.mentionRefsByText, refsByText)
          const merged = same ? cached : {
            ...(head.sessionId !== undefined ? { sessionId: head.sessionId } : {}),
            ...(head.id !== undefined ? { id: head.id } : {}),
            ...(head.turn !== undefined ? { turn: head.turn } : {}),
            ...(head.seq !== undefined ? { seq: head.seq } : {}),
            ...(head.step !== undefined ? { step: head.step } : {}),
            ...(sharedSegments ? { legacyRun: { time: spanStartTime, offset: offsets[r], count: bubbleCount, segments: sharedSegments } } : {}),
            kind: 'bot',
            texts,
            mentionRefsByText: refsByText,
            time: head.time,
            end,
          }
          nextCache.set(runKey, merged)
          out.push(merged)
        }
      } else {
        out.push(item)
      }
    }
    botRunCacheRef.current = nextCache
    return compactChatRows(out, { clock, visit, separatorGapMs: SEPARATOR_GAP_MS })
  }, [items, clock, visit?.seen, visit?.entered])
  const claimedPostKeys = useMemo(() => {
    const claimed = new Set()
    for (const row of rows) {
      if (row.kind !== 'post') continue
      const owner = row.sessionId ?? sessionId
      if (!owner) continue
      if (row.seq !== undefined && row.seq !== null && row.seq !== '') claimed.add(`${owner}:post:${row.seq}`)
      if (Number.isFinite(row.time)) claimed.add(`${owner}:post:${row.time}`)
    }
    return claimed
  }, [rows, sessionId])
  useEffect(() => {
    if (!clock || typeof actions?.noteTurnTime !== 'function') return
    rows.forEach((row, index) => {
      if (row.kind !== 'divider' && Number.isFinite(row.time)) {
        actions.noteTurnTime(sessionId, row.seq ?? `row:${index}`, 'first', row.time)
      }
    })
  }, [clock, sessionId, rows, actions])
  let before
  let newShown = false
  let prevBotRun = null
  const seenKeys = new Map()
  return rows.flatMap((row) => {
    // Keys stay stable across both prepends (earlier pages) and appends (new live messages).
    const baseKey = stableChatRowBaseKey(row)
    const count = seenKeys.get(baseKey) ?? 0
    seenKeys.set(baseKey, count + 1)
    const key = count === 0 ? baseKey : `${baseKey}#${count}`
    // A part's first entry shows its time under the part's line, as a chat's first one does.
    if (row.kind === 'divider') {
      before = undefined
      prevBotRun = null
      return [chatRow(row, key, { sessionId, selfId, roster, actions, useUi, hasUi, claimedPostKeys, showSpeaker: true, openFile, onBtwDelete, renderUserAttachments, renderUserText, renderDeliverables, wrapBotReply, locale })]
    }
    const pause = clock && Number.isFinite(row.time) && (before === undefined || row.time - before >= SEPARATOR_GAP_MS)
    if (Number.isFinite(row.end ?? row.time)) before = row.end ?? row.time
    const showSpeaker = row.kind !== 'bot'
      || pause
      || prevBotRun === null
      || (row.sessionId ?? null) !== prevBotRun.sessionId
      || (row.turn !== undefined && prevBotRun.turn !== undefined && row.turn !== prevBotRun.turn)
    prevBotRun = row.kind === 'bot' ? { sessionId: row.sessionId ?? null, turn: row.turn } : null
    // `claimedPostKeys` is only consulted for earlier-part rows (see reaction-key.js);
    // omitting it on current-part rows preserves `MemoGroupPostRow` memoization on appends.
    const rowClaimedKeys = row.sessionId !== undefined && row.sessionId !== sessionId ? claimedPostKeys : undefined
    const shown = chatRow(row, key, { sessionId, selfId, roster, actions, useUi, hasUi, claimedPostKeys: rowClaimedKeys, showSpeaker, openFile, onBtwDelete, renderUserAttachments, renderUserText, renderDeliverables, wrapBotReply, locale })
    const showNew = clock && !newShown && unseenSince(visit, row.time)
    if (showNew) newShown = true
    const out = []
    if (showNew) out.push(h(NewDivider, { key: `${key}:new` }))
    if (pause) out.push(h('div', { key: `${key}:clock`, className: 'bt-time-sep', role: 'separator' }, clockLabel(row.time)))
    out.push(shown)
    return out
  })
}

export function ProfileUpdateCell({ node }) {
  const source = node?.data?.source
  return source?.kind === 'bot' && source.role === 'update'
    ? eventText(t('Profile updated'))
    : h(CellEmpty)
}

export function TriggerCell({ node, sessionId, openFile, useRoster, useSessions, useTurnClock, useUi, actions }) {
  const roster = useRosterPick(useRoster, TRIGGER_ROSTER_FIELDS)
  const data = node.data
  const source = data.source !== null && typeof data.source === 'object' ? data.source : {}
  const legacyPostMentions = useSessionMentions(sessionId, source.kind === 'bot' && source.role === 'post'
    && source.postMentionRefs === undefined && contentText(data.content).includes('@') ? data.seq : undefined)
  // Team state (exchanges) is keyed by the Bot id; Session state by the part shown.
  const selfId = roster.byId[sessionId]?.id ?? sessionId
  // A resumed handoff keeps the relayed message's source, but it opens a part, not a run.
  // A deferred request was already shown where the Bot read it mid-turn; the turn
  // that answers it adds no second line.
  const deferred = source.kind === 'bot' && source.deferred === true
  const relayed = isRelayContext(data)
  const turn = node.location?.turn?.turn ?? data.turn
  // Noted before paint so a folded line never flashes in before its run's first line.
  useLayoutEffect(() => {
    if (relayed) actions.noteTurnPeer(sessionId, turn, source.senderSessionId)
  }, [relayed, sessionId, turn, source.senderSessionId])
  // Every trigger cell in one transcript asks for the same outline and turn peers:
  // the string values stay primitive for the store's equality check, while the scans
  // are cached by the outline array / turnClock snapshot so N cells scan once.
  const order = useSessions((list) => outlineSummary(
    list.projectionsBySession?.[sessionId]?.values?.turnOutline ?? list.byId?.[sessionId]?.projectionValues?.turnOutline,
  ).order)
  const peers = useTurnClock((state) => (relayed ? peersKeyOfTurns(state[sessionId]) : ''))
  // A conversation opened for the first time since it began starts under the
  // unread divider, with its opening time below it.
  const visit = useUi(state => state.visits?.[sessionId])
  const hiddenTurns = roster.exchangeTurns[sessionId]
  const unreadOpening = useTurnClock((state) => {
    const first = openingTurn(state[sessionId], order, hiddenTurns)
    return first !== null && first.turn === turn && unseenSince(visit, first.start) ? clockLabel(first.start) : ''
  })
  const renderEarlierAttachments = useCallback(
    row => h(EarlierUserAttachments, { row, sessionId }),
    [sessionId],
  )
  const body = triggerBody()
  return unreadOpening
    ? h(Fragment, null, h('div', { className: 'bt-open-new' }, h(NewDivider), h('div', { className: 'bt-time-sep', role: 'separator' }, unreadOpening)), body)
    : (body ?? h(CellEmpty))

  function triggerBody() {
    if (source.kind === 'bot') {
      // A part opens with its handoff package, so the earlier parts go right above it.
      if (source.handoff === true) {
        // The new part can arrive before its roster entry. Wait for its owner so the
        // first page requests the right files without resetting pagination on the next poll.
        if (!roster.byId[sessionId] && !roster.roomsById[sessionId]) return null
        return h(EarlierParts, { sessionId, roster, actions, openFile, useUi, renderUserAttachments: renderEarlierAttachments })
      }
      // Group turns belong to the group chat; the member's own chat stays one-to-one.
      // Background task handoff notices and computer handback notices are model-only context.
      if (source.role === 'kickoff' || source.role === 'room' || source.role === 'goal' || source.role === 'task-handoff' || source.role === 'handback') return null
      // The secret card itself shows what the user did; the note to the Bot stays out.
      if (source.role === 'secret' || deferred) return null
      // A non-waking profile notice still appears as a chat event.
      if (source.role === 'update') return h(ProfileUpdateCell, { node })
      if (source.role === 'note' || source.role === 'cancelled' || source.silent === true || isWorkerResultSource(source)) return null
      if (source.role === 'post') {
        // A post logged into a running round already shows there, not again as a trigger.
        if (source.logged !== undefined) return null
        // A member's late failure, its work picked up after a restart, its work the user
        // stopped, the end of its work, or a user-continued pause shows as an event of the round.
        if (source.failed !== undefined || source.resumed === true || source.stopped === true || source.done === true || source.resumedPause === true) return null
        const room = roster.roomsById[sessionId]
        const poster = roster.byId[source.senderSessionId] ?? { id: source.senderSessionId, name: source.senderName ?? t('a Bot'), color: 'gray' }
        // A post past what a message holds came as a file, with its start only.
        const file = source.length === undefined ? undefined : (data.content ?? []).find(block => block?.type === 'file')?.attachment
        const text = stripHeader(contentText(data.content))
        // A trigger's data carries no turn; its event seq / exchangeId is the durable name of this post.
        const postMessageId = typeof source.exchangeId === 'string' && source.exchangeId !== '' ? `post:${source.exchangeId}` : undefined
        const reactionId = postReactionIdentity({
          partSessionId: sessionId,
          sessionId,
          roster,
          seq: data.seq ?? node.key,
          messageId: postMessageId,
          time: data.time,
        })
        return h(GroupMessage, {
          bot: poster, text: file ? stripLongNote(text) : text, files: presentedFiles(source.presented), openFile, room, sessionId, roster, actions,
          msgKey: reactionId?.key, legacyMsgKeys: reactionId?.legacy, useUi, time: data.time,
          claims: source.claims, anchorSessionId: sessionId, turn, messageId: postMessageId,
          changes: source.changes,
          mentionRefs: source.postMentionRefs ?? legacyPostMentions?.post,
          whole: file ? {
            length: source.length,
            ...(Number.isFinite(source.displayLength) ? { displayLength: source.displayLength } : {}),
            load: () => actions.fileText(file),
            mentionRefs: source.wholePostMentionRefs ?? legacyPostMentions?.wholePost,
          } : undefined,
        })
      }
      if (source.role === 'report') {
        return h(GroupEvent, { prefix: t('Replies from'), room: roster.roomsById[source.roomId], name: t('a group chat'), roster, actions })
      }
      if (SELF_START_ROLES.has(source.role) && hiddenTurns?.includes(turn)) return null
      // A request carried on keeps its role, but its message line was shown already.
      if (source.role === 'resume' || source.resumed === true) return eventText(t('Picked up its work after a restart'))
      if (source.role === 'retry' || source.retried === true) return eventText(t('Asked to make the tool call it wrote as text'))
      // The repair card's Retry: the user's message is not sent again, nor is the note to the Bot.
      if (source.role === 'continue') return eventText(t('Went on after the failed turn'))
      if (SELF_START_ROLES.has(source.role)) return eventText(selfStartLabel(source.role, source.note))
      const run = relayed ? commRunFromIndex(commRunIndexOf(order, parsedPeers(peers), hiddenTurns), turn) : null
      if (run === 'folded') return null
      const sender = roster.byId[source.senderSessionId] ?? { id: source.senderSessionId, name: source.senderName ?? t('a Bot'), color: 'gray' }
      const count = run?.count ?? (isHiddenTurn(roster, sessionId, turn) ? 2 : 1)
      // Peers may be named by any part of their chat, so they are matched by Bot.
      const bots = [sender]
      for (const peer of (run?.peerIds ?? []).map(id => roster.byId[id]).filter(Boolean)) {
        if (!bots.some(bot => bot.id === peer.id)) bots.push(peer)
      }
      return h(EventLine, {
        prefix: source.role === 'stopped' ? t('Stopped by')
          : source.role === 'ask_back' ? t('Question from')
            : source.role === 'answer' ? t('Answer from')
              : count > 1 ? t('{count} messages with', { count }) : t('Message from'),
        bots,
        onOpen: bot => actions.openExchange(selfId, bot.id),
        whole: true,
      })
    }
    if (source.kind === 'schedule') {
      // An administrative [SCHEDULE CHANGE] sync is not a delivery of the task: the
      // chat never renders it — not as "Routine started", not as raw framing. Genuine
      // [SCHEDULE REMINDER] deliveries frame their prompts as JSON fields, so this
      // first-line test can never swallow one (see text.js isScheduleChangeText).
      if (isScheduleChangeText(contentText(data.content))) return null
      const prompts = reminderPrompts(contentText(data.content))
      return eventText(prompts.length > 0 ? t('Scheduled task: {text}', { text: prompts.join(' · ').slice(0, 80) }) : t('Routine started'))
    }
    if (source.kind === 'user-question-reply' || source.kind === 'goal') return null
    if (source.kind === 'code-mode') {
      // Only hide internal soft direct-call reminders (`[code-mode] ...`); keep
      // background script completion (`[Background script ...]`) and progress
      // (`[Script notify ...]`) trigger summaries visible in the chat stream.
      if (source.reminder === true || source.form === 'soft-reminder' || /^\[code-mode\]\s/.test(contentText(data.content).trimStart())) {
        return null
      }
    }
    return eventText(contentText(data.content).slice(0, 80) || t('Update'))
  }
}

// The header's new-message pills look for the divider every frame; a query for it
// walks the whole transcript whenever there is none, so the dividers register here.
const newDividers = new Set()
const newDividerListeners = new Set()

export function subscribeNewDividers(listener) {
  newDividerListeners.add(listener)
  return () => { newDividerListeners.delete(listener) }
}

function notifyNewDividers() {
  for (const listener of newDividerListeners) listener()
}

export function newDividerIn(scroller) {
  let first = null
  for (const node of newDividers) {
    if (!scroller.contains(node)) continue
    if (first === null || first.compareDocumentPosition(node) & first.DOCUMENT_POSITION_PRECEDING) first = node
  }
  return first
}

export function NewDivider() {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const node = ref.current
    newDividers.add(node)
    notifyNewDividers()
    return () => {
      newDividers.delete(node)
      notifyNewDividers()
    }
  }, [])
  return h('div', { ref, className: 'bt-new-sep', role: 'separator', 'aria-label': t('New messages') }, h('span', null, t('New')))
}

export function TurnProcessCell({ node, sessionId, turnProcess, useRoster, useUi, useTurnClock, actions }) {
  const open = turnProcess === undefined || !turnProcess.foldable || turnProcess.open
  const turn = node?.location?.turn?.turn ?? node?.data?.turn
  const turnKey = `${sessionId ?? ''}:${turn ?? node?.key ?? ''}`
  const openedKeyRef = useRef(null)
  useEffect(() => {
    if (open) {
      if (openedKeyRef.current === turnKey) openedKeyRef.current = null
      return
    }
    if (openedKeyRef.current === turnKey) return
    openedKeyRef.current = turnKey
    turnProcess.setOpen(true)
  }, [open, turnProcess, turnKey])
  const start = node?.location?.turn?.start?.time
  const hidden = useRoster(roster => isHiddenTurn(roster, sessionId, turn))
  // Exchange turns hide their replies but still show their trigger chip, so their start
  // counts for separators too.
  useEffect(() => {
    actions.noteTurnTime(sessionId, turn, 'first', start)
  }, [sessionId, turn, start])
  // The reply to a turn the user saw begin arrived while the user was away.
  const visit = useUi(state => state.visits?.[sessionId])
  const fresh = useTurnClock((state) => {
    const own = state[sessionId]?.[turn]
    return !hidden && typeof visit?.seen === 'number' && own?.first !== undefined && own.first <= visit.seen
      && own.end !== undefined && own.end > visit.seen && own.end <= visit.entered
  })
  return fresh ? h(NewDivider) : h(CellEmpty)
}

export function Nothing() { return null }

export { CellEmpty }

// A pause longer than this splits the transcript with a time separator.
const SEPARATOR_GAP_MS = 30 * 60 * 1000
const turnStartIndexCache = new WeakMap()
function turnStartIndexOf(turns) {
  let cached = turnStartIndexCache.get(turns)
  if (cached !== undefined) return cached
  const ordered = []
  for (const key in turns) {
    const first = turns[key]?.first
    if (first !== undefined) ordered.push([Number(key), first])
  }
  ordered.sort((a, b) => a[0] - b[0])
  const nextByTurn = new Map()
  for (let i = 0; i < ordered.length - 1; i += 1) {
    nextByTurn.set(ordered[i][0], ordered[i + 1][1])
  }
  cached = { ordered, nextByTurn }
  turnStartIndexCache.set(turns, cached)
  return cached
}
function nextTurnStart(turns, turn) {
  if (!turns || (!Number.isFinite(turn) && turn !== -Infinity)) return undefined
  const { ordered, nextByTurn } = turnStartIndexOf(turns)
  if (ordered.length === 0) return undefined
  if (turn === -Infinity) return ordered[0][1]
  const direct = nextByTurn.get(turn)
  if (direct !== undefined) return direct
  // Binary search for the smallest turn strictly greater than `turn` (handles turns
  // without their own `first` timestamp or the final turn).
  let lo = 0
  let hi = ordered.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (ordered[mid][0] <= turn) lo = mid + 1
    else hi = mid
  }
  return lo < ordered.length ? ordered[lo][1] : undefined
}
// A transcript's turn outline is consumed by every TriggerCell and by the header. All
// producers replace the outline array immutably (appendTurnOutline copies entries;
// syncOutlineFromFacts builds a new array), but an in-place append still has to
// invalidate the derived summary, so the length and last turn are checked; a replaced
// outline is a new WeakMap key anyway.
const outlineSummaryCache = new WeakMap()
const EMPTY_OUTLINE_SUMMARY = Object.freeze({ order: '', length: 0, lastTurn: undefined })
function outlineSummary(outline) {
  if (!Array.isArray(outline)) return EMPTY_OUTLINE_SUMMARY
  const length = outline.length
  const cached = outlineSummaryCache.get(outline)
  if (cached !== undefined && cached.length === length) {
    if (length === 0) return cached
    if (cached.lastTurn === outline[length - 1]?.turn) return cached
  }
  const raw = outline.map(entry => entry?.turn)
  const summary = { order: raw.join(','), length, lastTurn: length === 0 ? undefined : raw[length - 1] }
  outlineSummaryCache.set(outline, summary)
  return summary
}

// A parsed order string, matching the old `order.split(',').filter(Boolean).map(Number)`.
const relayOrderCache = new Map()
function parsedRelayOrder(order) {
  let turns = relayOrderCache.get(order)
  if (turns !== undefined) return turns
  turns = order === '' ? [] : order.split(',').filter(Boolean).map(Number)
  if (relayOrderCache.size >= 64) relayOrderCache.clear()
  relayOrderCache.set(order, turns)
  return turns
}

// Hidden exchange turns (roster.exchangeTurns[sessionId]) are replaced when the roster
// changes; key them by value so a recreated array with the same entries hits the
// caches, and validate length/last in case an array is ever mutated in place.
const hiddenTurnsKeyCache = new WeakMap()
function hiddenTurnsKey(hiddenTurns) {
  if (!Array.isArray(hiddenTurns) || hiddenTurns.length === 0) return ''
  const length = hiddenTurns.length
  const last = hiddenTurns[length - 1]
  const cached = hiddenTurnsKeyCache.get(hiddenTurns)
  if (cached !== undefined && cached.length === length && cached.last === last) return cached.key
  const key = hiddenTurns.join(',')
  hiddenTurnsKeyCache.set(hiddenTurns, { length, last, key })
  return key
}

// turnClock snapshots replace state[sessionId] and its turn entries
// (actions.noteTurnTime/noteTurnPeer spread), so a per-turns-object cache stays valid
// until the next clock update. The lookup replaces the old per-cell Object.keys scan;
// the selector still returns a primitive string.
const turnPeersCache = new WeakMap()
function peersKeyOfTurns(turns) {
  if (!turns) return ''
  const cached = turnPeersCache.get(turns)
  if (cached !== undefined) return cached
  const key = Object.keys(turns)
    .filter(turn => turns[turn].peer !== undefined)
    .map(turn => `${turn}:${turns[turn].peer}`)
    .join(',')
  turnPeersCache.set(turns, key)
  return key
}

// The parsed peer map for that string, shared by every cell in the same snapshot.
const parsedPeersCache = new Map()
const EMPTY_PEERS = Object.freeze({})
function parsedPeers(peers) {
  if (peers === '') return EMPTY_PEERS
  const cached = parsedPeersCache.get(peers)
  if (cached !== undefined) return cached
  const map = {}
  for (const pair of peers.split(',').filter(Boolean)) {
    const at = pair.indexOf(':')
    map[Number(pair.slice(0, at))] = pair.slice(at + 1)
  }
  const frozen = Object.freeze(map)
  if (parsedPeersCache.size >= 64) parsedPeersCache.clear()
  parsedPeersCache.set(peers, frozen)
  return frozen
}

// The relayed-cell run table depends on the order, the peers and the hidden turns;
// every cell in the same transcript shares one table and reads its turn from it.
const commRunIndexCache = new WeakMap()
function commRunIndexOf(order, peers, hiddenTurns) {
  let byOrder = commRunIndexCache.get(peers)
  if (byOrder === undefined) { byOrder = new Map(); commRunIndexCache.set(peers, byOrder) }
  let byHidden = byOrder.get(order)
  if (byHidden === undefined) {
    if (byOrder.size >= 8) byOrder.clear()
    byHidden = new Map()
    byOrder.set(order, byHidden)
  }
  const key = hiddenTurnsKey(hiddenTurns)
  let index = byHidden.get(key)
  if (index === undefined) {
    if (byHidden.size >= 8) byHidden.clear()
    index = commRunIndex(parsedRelayOrder(order), peers, hiddenTurns ?? [])
    byHidden.set(key, index)
  }
  return index
}

const parsedFirstTurns = new Map()
function parsedFirstTurnsOf(firstTurns) {
  const cached = parsedFirstTurns.get(firstTurns)
  if (cached !== undefined) return cached
  const listed = firstTurns.split(',').map(Number)
  const parsed = { listed, listedSet: new Set(listed) }
  if (parsedFirstTurns.size >= 64) parsedFirstTurns.clear()
  parsedFirstTurns.set(firstTurns, parsed)
  return parsed
}
const openingTurnCache = new WeakMap()
function computeOpeningTurn(turns, firstTurns, hiddenTurns) {
  const start = nextTurnStart(turns, -Infinity)
  if (start === undefined) return null
  const turn = Number(Object.keys(turns).filter(key => turns[key].first === start)[0])
  const { listed, listedSet } = parsedFirstTurnsOf(firstTurns)
  const earlier = listed.filter(entry => entry < turn)
  return listedSet.has(turn) && earlier.every(entry => hiddenTurns?.includes(entry)) ? { turn, start } : null
}
// The first turn the transcript shows: the earliest rendered start, with only hidden
// exchange turns before it. `firstTurns` lists the outline's first turns.
// Cached per (turns snapshot, outline list, hidden turns): every TriggerCell in one
// transcript asks with the same three inputs and only compares `first.turn` to its own.
export function openingTurn(turns, firstTurns, hiddenTurns) {
  if (!turns || !firstTurns) return null
  let byOrder = openingTurnCache.get(turns)
  if (byOrder === undefined) { byOrder = new Map(); openingTurnCache.set(turns, byOrder) }
  let byHidden = byOrder.get(firstTurns)
  if (byHidden === undefined) {
    if (byOrder.size >= 8) byOrder.clear()
    byHidden = new Map()
    byOrder.set(firstTurns, byHidden)
  }
  const hiddenKey = hiddenTurnsKey(hiddenTurns)
  if (byHidden.has(hiddenKey)) return byHidden.get(hiddenKey)
  const result = computeOpeningTurn(turns, firstTurns, hiddenTurns)
  if (byHidden.size >= 8) byHidden.clear()
  byHidden.set(hiddenKey, result)
  return result
}
// Began after the user last left the conversation and before this visit opened it.
export const unseenSince = (visit, time) => typeof visit?.seen === 'number' && time > visit.seen && time <= visit.entered

// An entry in DSH's own turn tail, after what other plugins put there (the cards of
// the files a turn delivered). The tail sits right before the next turn's first row,
// so the separator for a pause between turns renders here.
export function TurnTailCell({ turn: location, sessionId, useTurnClock, useUi, actions }) {
  const turn = location.turn
  // DSH builds the tail from the turn's end, so it is there.
  const time = location.end.time
  useEffect(() => { actions.noteTurnTime(sessionId, turn, 'end', time) }, [sessionId, turn, time])
  const label = useTurnClock((state) => {
    const start = nextTurnStart(state[sessionId] ?? {}, turn)
    return start !== undefined && start - time >= SEPARATOR_GAP_MS ? clockLabel(start) : ''
  })
  // The unread divider sits before the first turn that began after the last visit;
  // turns that begin while the conversation is open were watched live.
  const visit = useUi(state => state.visits?.[sessionId])
  const fresh = useTurnClock((state) => {
    if (typeof visit?.seen !== 'number' || time > visit.seen) return false
    const start = nextTurnStart(state[sessionId] ?? {}, turn)
    return start !== undefined && start > visit.seen && start <= visit.entered
  })
  if (!label && !fresh) return null
  return h(Fragment, null,
    label ? h('div', { className: 'bt-time-sep', role: 'separator' }, label) : null,
    fresh ? h(NewDivider) : null)
}

// The time since `at`, from 1s. It ticks on its own whole seconds, so its parent does
// not render again each second. `dot` leads it with a separator, for a line it ends.
export function Elapsed({ at, className, dot = true }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    let timer = 0
    const doc = typeof document === 'undefined' ? null : document
    const stop = () => {
      if (timer) {
        clearTimeout(timer)
        timer = 0
      }
    }
    const tick = () => {
      timer = 0
      const time = Date.now()
      setNow(time)
      if (doc?.hidden === true) return
      timer = setTimeout(tick, 1000 - (((time - at) % 1000) + 1000) % 1000)
    }
    const onVisibility = () => {
      if (doc?.hidden === true) {
        stop()
      } else {
        stop()
        tick()
      }
    }
    if (doc?.hidden !== true) tick()
    doc?.addEventListener?.('visibilitychange', onVisibility)
    return () => {
      doc?.removeEventListener?.('visibilitychange', onVisibility)
      stop()
    }
  }, [at])
  const label = elapsedLabel(Math.max(1000, now - at))
  return h('span', { className }, dot ? `· ${label}` : label)
}

// The calls ToolCell draws. A PTC program (`run_code`) dispatches the real tools as
// its sub-calls, so a call draws by its own name wherever it sits in the tree.
const DRAWN = new Set([...EVENT_TOOLS, ...CARD_TOOLS])
export const isBotTool = name => DRAWN.has(name) || isComputerCall(name)

// The root and its sub-calls in dispatch order, each call once.
export const callTree = walkCalls
