import { createElement as h, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { BotMark, RoomAvatar, dmPreparingOf, toolState } from './mark.js'
import { Elapsed, Shimmer, PHRASES, localActivityNote, workPhrase } from './cells.js'
import { noteClientError } from './diagnostics.js'
import { reducedEffects, reducedMotion } from './motion.js'
import { currentPart } from './text.js'
import { metaToolTextName } from '../shared/meta-tools.js'
import { t } from './i18n.js'

// -------------------------------------------------------------------------
// The activity row: the Bot's mark and a shimmering phrase at the transcript
// tail while it works. It lives in the shell's running status, steps aside while a
// reply streams, and holds each phrase long enough to read.

const PHRASE_HOLD_MS = 800
// When a local CLI emits a brief handoff line ("Waiting for subagent...") and
// then pauses silently while waiting on background work, resurface the waiting
// activity row once text streaming goes quiet for this long.
const STREAM_PAUSE_MS = 3_000
const drawPhrase = pool => t(pool[Math.min(pool.length - 1, Math.floor(Math.random() * pool.length))])
export { reducedMotion }

// A turn that streams text first and runs a tool after keeps its row once the
// tool starts: streaming alone hides it, but running work must not. Pre-turn DM
// capability preparation (`preparing`) surfaces before `running` flips true.
export const rowVisible = ({ running, preparing = false, streaming, tools, relaying, bot, room }) =>
  (running || preparing) && (!streaming || tools.length > 0) && !relaying && (bot !== undefined || room !== undefined)

const validTime = value => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined)
// Tools that pause for user UI interaction, relay group rounds, or represent legacy tasks
// never surface as DM tool-activity fallback copy.
const HOST_SILENT_TOOLS = new Set(['task', 'ask_user', 'request_secret', 'show_view', 'group_relay'])

// Isolated fallback for legacy snapshots emitted before hosts projected `work.sessions`.
// Matches `work.bots[bot.id]` only when viewing the Bot's current foreground DM part and
// no sibling DM part shares or owns the active turn.
function legacyBotWorkFallback({ sessionId, bot, work, start }) {
  if (currentPart(bot) !== sessionId) return undefined
  const entry = work.bots?.[bot.id]
  if (!entry || entry.roomId !== undefined) return undefined
  const since = validTime(entry.since)
  if (entry.switching !== true && start !== undefined && since !== undefined && since !== start) return undefined
  const otherParts = new Set([...(bot.parts ?? []), bot.id, bot.sessionId].filter(id => typeof id === 'string' && id !== '' && id !== sessionId))
  for (const id of otherParts) {
    const otherStart = validTime(work.turns?.[id])
    if (start !== undefined ? otherStart === start : otherStart !== undefined) return undefined
  }
  return entry
}

const isBotAlias = (sessionId, bot, work) =>
  bot !== undefined
  && sessionId === bot.id
  && currentPart(bot) !== sessionId
  && !(Array.isArray(bot.parts) && bot.parts.includes(sessionId))
  && work?.sessions?.[sessionId] === undefined
  && work?.turns?.[sessionId] === undefined
  && work?.steered?.[sessionId] === undefined

const effectiveBotSessionId = (sessionId, bot, work) =>
  isBotAlias(sessionId, bot, work) ? currentPart(bot) : sessionId

// Resolve the host work entry belonging specifically to this Bot DM session.
// `work.sessions[sessionId]` is the authoritative path on modern hosts; snapshots
// missing `work.sessions` delegate to `legacyBotWorkFallback`.
export function dmHostWork({ sessionId, bot, work }) {
  if (!bot || !work || typeof work !== 'object') return undefined
  const effectiveSessionId = effectiveBotSessionId(sessionId, bot, work)
  const start = validTime(work.turns?.[effectiveSessionId])
  if (work.sessions == null) return legacyBotWorkFallback({ sessionId: effectiveSessionId, bot, work, start })
  const entry = work.sessions[effectiveSessionId]
  if (!entry || entry.roomId !== undefined) return undefined
  if (entry.botId !== undefined && entry.botId !== bot.id) return undefined
  const since = validTime(entry.since)
  if (entry.switching !== true && start !== undefined && since !== undefined && since !== start) return undefined
  return entry
}

// Project the host DM work fields read by the activity row and reuse `prev` when
// every field matches, avoiding `JSON.stringify` / `JSON.parse` on unrelated `work` ticks.
export function selectHostWork(prev, entry) {
  if (!entry || entry.switching === true || entry.roomId !== undefined) return null
  const tool = typeof entry.tool === 'string' ? entry.tool : ''
  if (tool === '' || HOST_SILENT_TOOLS.has(tool)) return null
  const said = typeof entry.said === 'string' ? entry.said : ''
  const note = typeof entry.note === 'string' ? entry.note : ''
  const target = typeof entry.target === 'string' ? entry.target : ''
  const waiting = entry.waiting === true
  const since = validTime(entry.since)
  const toolSince = validTime(entry.toolSince)
  if (
    prev !== null
    && prev.tool === tool
    && prev.said === said
    && prev.note === note
    && prev.target === target
    && prev.waiting === waiting
    && prev.since === since
    && prev.toolSince === toolSince
  ) {
    return prev
  }
  return { tool, said, note, target, waiting, since, toolSince }
}

// Convert a host DM work entry into an activity note. Local CLI actions (`cli`,
// async `waiting` waits, and local-CLI `read` lines) keep `localActivityNote`
// mapping and timestamp competition with streamed `agent:*` lines; all DSH tools
// render their real `workPhrase` as fallback when the local transcript has no label.
export function hostWorkNote(entry) {
  if (!entry || entry.switching === true || entry.roomId !== undefined) return null
  const tool = typeof entry.tool === 'string' ? entry.tool : ''
  if (tool === '' || HOST_SILENT_TOOLS.has(tool)) return null
  const hasRichOwn = (typeof entry.said === 'string' && entry.said.trim() !== '')
    || (typeof entry.target === 'string' && entry.target.trim() !== '')
  if (tool === 'cli' || entry.waiting === true) {
    return localActivityNote(entry.note ?? '', tool === 'read' ? 'read' : 'cli')
  }
  if (tool === 'read' && !hasRichOwn && typeof entry.note === 'string' && entry.note.trim() !== '') {
    const local = localActivityNote(entry.note, 'read')
    if (local && (local.label !== null || local.waiting === true || metaToolTextName(entry.note.trim()) !== undefined)) {
      return local
    }
  }
  return { label: workPhrase(entry), state: toolState(tool), fallbackOnly: true }
}

// Whether a host-confirmed mid-turn steer (`inputAt`, on the host clock) supersedes
// the selected activity. Host-sourced work and transcript cells carrying `hostAt`
// compare host clock to host clock; live-observed steers also tag existing client-only
// notes via `preSteer`/`postSteer` so browser/host clock skew cannot flip precedence.
export function isSteerNewer(inputAt, selected) {
  if (!(inputAt > 0)) return false
  if (!selected) return true
  if (selected.source === 'local') {
    const hostToolSince = validTime(selected.hostToolSince)
    if (hostToolSince !== undefined) return inputAt > hostToolSince
    const hostSince = validTime(selected.hostSince)
    return hostSince === undefined || inputAt >= hostSince
  }
  const hostAt = validTime(selected.hostAt)
  if (hostAt !== undefined) return inputAt > hostAt
  if (selected.preSteer === true) return true
  if (selected.postSteer === true) return false
  return inputAt > (selected.at ?? 0)
}

// Pick the newest in-flight activity across chat live-notes and host work status,
// so visibility, steer freshness, and copy all agree on the same entry. Host work
// stays set through final text streaming (turns.js clears it on turn/end), so it
// only competes while no reply text is streaming, a chat tool is already active,
// or reply streaming has paused while waiting on an async local subagent.
export function pickActivity({ tools, localNote, localAt = 0, streaming = false, streamPaused = false }) {
  const chatTool = tools.at(-1)
  const hostTool = localNote && (!streaming || tools.length > 0 || (localNote.waiting === true && streamPaused))
    ? { ...localNote, at: localAt, source: 'local' }
    : undefined
  if (hostTool) {
    if (!chatTool) return hostTool
    if (hostTool.fallbackOnly === true) {
      if (!chatTool.label && Boolean(hostTool.label)) return hostTool
    } else if (hostTool.at > (chatTool.at ?? 0)) {
      return hostTool
    }
  }
  return chatTool ? { ...chatTool, source: 'tool' } : undefined
}

// Retired: per-Bot background task sessions no longer exist (#2808).
export function backgroundActivity() {
  return null
}

// Only a host-confirmed mid-turn steer (`steeredAt`, set once the Bot actually
// reads the interjection) restarts a running turn's phrase and clock. Optimistic
// or unread `pendingSubmissions` (queued or waiting unread in inbox['next-step'])
// must never fake a fresh turn clock while the previous turn is still running.
export const freshInputAt = (_submissions, steeredAt) =>
  typeof steeredAt === 'number' && Number.isFinite(steeredAt) && steeredAt > 0 ? steeredAt : 0

// The shell's running status renders inside the flow, before its pending steering
// rows, so hosting the row there puts it above an interjection's echo and it jumps
// below the message once the echo commits. The flow is the column around the shell's
// slot: the row mounts at its end, after every row the shell draws, and stays there.
// The slot can sit under wrappers the shell adds around the flow, so the search is a
// descendant one; a flow without a slot falls back to the first flow. No flow at all
// is a mount failure, noted once per page — the observer keeps retrying in case the
// transcript is only mid-mount.
// The slot sits at the end of the flow, so the search walks the whole transcript; it
// runs every frame the transcript changes, so the last slot found is kept while it
// stays in its flow and running. The row lets it go when it stops, so a chat left
// behind is not held in memory.
let mountMissed = false
let runningSlot = null
export function findHost() {
  const kept = runningSlot?.slot
  if (kept?.ownerDocument === document && kept?.isConnected && runningSlot.host?.isConnected && kept.hasAttribute('data-bt-running') && kept.closest('[data-bt-flow]') === runningSlot.host) return runningSlot.host
  const slot = document.querySelector('[data-bt-flow] [data-bt-running]')
  const node = slot?.closest('[data-bt-flow]') ?? document.querySelector('[data-bt-flow]')
  runningSlot = slot ? { slot, host: node } : null
  if (node === null && !mountMissed) {
    mountMissed = true
    noteClientError('activity row', new Error('[data-bt-flow] not found'))
  }
  return node
}

export function releaseHost() {
  runningSlot = null
}

function useRunningHost(active) {
  const [host, setHost] = useState(null)
  useEffect(() => {
    if (!active) { releaseHost(); setHost(null); return undefined }
    let frame = 0
    let currentHost = null
    let currentSlot = null
    let narrowMode = false
    const attachSubtree = () => {
      narrowMode = false
      observer.disconnect()
      observer.observe(document.querySelector('[data-bt-scroll]') ?? document.body, { childList: true, subtree: true })
    }
    const attachNarrow = (node) => {
      narrowMode = true
      observer.disconnect()
      observer.observe(node, { childList: true })
      if (node.parentElement) observer.observe(node.parentElement, { childList: true })
    }
    const find = () => {
      frame = 0
      const node = findHost()
      currentHost = node
      currentSlot = node && runningSlot?.host === node ? runningSlot.slot : null
      if (currentHost?.isConnected && currentSlot?.isConnected && currentSlot.hasAttribute('data-bt-running') && currentHost.contains(currentSlot)) {
        if (!narrowMode) attachNarrow(currentHost)
      } else if (narrowMode) {
        attachSubtree()
      }
      setHost(prev => (prev === node ? prev : node))
    }
    const observer = new MutationObserver(() => {
      if (currentHost?.isConnected && currentSlot?.isConnected && currentSlot.hasAttribute('data-bt-running') && currentHost.contains(currentSlot)) return
      if (narrowMode) attachSubtree()
      if (!frame) frame = requestAnimationFrame(find)
    })
    attachSubtree()
    find()
    return () => { cancelAnimationFrame(frame); observer.disconnect(); releaseHost() }
  }, [active])
  return host
}

// New rows slide in. The first paint of a transcript, history
// loaded above, and bulk loads arrive without motion.
function useRowEntrances(replacing) {
  const check = useRef(replacing)
  check.current = replacing
  useEffect(() => {
    const seen = new WeakSet()
    const started = Date.now()
    let column = null
    let frame = 0
    let waiting = false
    const settle = (event) => {
      if (event.target !== event.currentTarget || !event.animationName.startsWith('bt-row')) return
      delete event.currentTarget.dataset.btEnter
      event.currentTarget.removeEventListener('animationend', settle)
    }
    const scan = () => {
      frame = 0
      const next = column?.isConnected ? column : document.querySelector('[data-bt-flow]')
      if (next !== column) {
        observer.disconnect()
        column = next
        if (column) {
          waiting = false
          observer.observe(column, { childList: true })
        }
      }
      if (!column) {
        if (!waiting) {
          waiting = true
          observer.observe(document.querySelector('[data-bt-scroll]') ?? document.body, { childList: true, subtree: true })
        }
        return
      }
      const items = []
      for (const child of column.children) {
        if (child.hasAttribute('data-bt-flow-key')) items.push(child)
      }
      let last = -1
      for (let index = 0; index < items.length; index += 1) {
        if (seen.has(items[index])) last = index
      }
      if (reducedEffects()) return
      if (last < 0 || Date.now() - started < 800) {
        for (const item of items) {
          if (!seen.has(item) && item.offsetHeight > 0) seen.add(item)
        }
        return
      }
      const fresh = []
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]
        if (seen.has(item)) continue
        if (item.offsetHeight > 0) fresh.push({ item, index })
      }
      for (const entry of fresh) seen.add(entry.item)
      if (fresh.length > 3) return
      for (const { item, index } of fresh) {
        if (index < last) continue
        const reply = [undefined, 'assistant-step', 'tool-call'].includes(item.dataset.btFlowKind)
        item.dataset.btEnter = reply && check.current() ? 'after-collapse' : 'new'
        item.addEventListener('animationend', settle)
      }
    }
    const observer = new MutationObserver(() => { if (!frame) frame = requestAnimationFrame(scan) })
    scan()
    return () => { cancelAnimationFrame(frame); observer.disconnect() }
  }, [])
}

// Resolve the server-side start timestamp for a running conversation so switching
// away and back continues the elapsed timer instead of resetting to client mount time.
export function serverTurnStart({ sessionId, bot, room, agentId, work }) {
  const botAlias = isBotAlias(sessionId, bot, work)
  const direct = botAlias ? undefined : validTime(work?.turns?.[sessionId])
  if (direct !== undefined) return direct
  if (room !== undefined) {
    const part = currentPart(room)
    const roomTurn = validTime(work?.turns?.[part]) ?? validTime(work?.turns?.[room.id])
    if (roomTurn !== undefined) return roomTurn
    const entries = (work?.rooms?.[room.id] ?? []).filter(item => item?.switching !== true && validTime(item?.since) !== undefined)
    const active = entries.filter(item => item.tool !== 'task')
    const pool = active.length > 0 ? active : entries
    if (pool.length > 0) return Math.min(...pool.map(item => item.since))
  }
  if (bot !== undefined) {
    const part = currentPart(bot)
    if (botAlias) {
      const partTurn = validTime(work?.turns?.[part])
      if (partTurn !== undefined) return partTurn
    }
    const entry = work?.sessions !== undefined && work.sessions !== null
      ? (botAlias ? work.sessions[part] : work.sessions[sessionId])
      : (sessionId === part || botAlias ? work?.bots?.[bot.id] : undefined)
    if (entry && entry.roomId === undefined && entry.switching !== true && (entry.botId === undefined || entry.botId === bot.id)) {
      const since = validTime(entry.since)
      if (since !== undefined) return since
    }
  }
  if (agentId !== undefined) {
    const since = validTime(work?.agents?.[agentId]?.since)
    if (since !== undefined) return since
  }
  return undefined
}

export function serverSteeredAt({ sessionId, bot, room, work }) {
  const botAlias = isBotAlias(sessionId, bot, work)
  const direct = botAlias ? undefined : validTime(work?.steered?.[sessionId])
  if (direct !== undefined) return direct
  if (room !== undefined) return validTime(work?.steered?.[currentPart(room)]) ?? validTime(work?.steered?.[room.id])
  if (botAlias) return validTime(work?.steered?.[currentPart(bot)])
  return undefined
}

export function ActivityIndicator({ sessionId, away = false, useRoster, useSessionStatus, useLive, useWork, actions }) {
  const roster = useRoster(value => value)
  const bot = roster.byId[sessionId]
  const room = roster.roomsById[sessionId]
  const agentId = !bot && !room ? roster.agentOf?.[sessionId] : undefined
  const running = useSessionStatus(map => map.get(sessionId)?.running === true)
  const turnAt = useWork?.(work => serverTurnStart({ sessionId, bot, room, agentId, work }))
  // Until the host reports the turn's start, the clock counts from when this window
  // saw the run begin.
  const runAt = useRef(0)
  if (!running) runAt.current = 0
  else if (runAt.current === 0) runAt.current = Date.now()
  const steeredAt = useWork?.(work => serverSteeredAt({ sessionId, bot, room, work }))
  const inputAt = running ? freshInputAt(undefined, steeredAt) : 0
  // The one switch the row names: a working-folder move jumps the chat to a fresh
  // part while a turn is not running, so without it the conversation just empties.
  const moveAt = useWork?.((work) => {
    const entry = bot !== undefined ? dmHostWork({ sessionId, bot, work })
      : room !== undefined ? work.rooms?.[room.id]?.find(item => item.self === true) : undefined
    return entry?.switching === true && entry.folder === true && entry.roomId === undefined ? (validTime(entry.since) ?? 0) : 0
  }) ?? 0
  // Pre-turn DM capability preparation (cold MCP startup before message injection):
  // surfaces immediately on the active DM part even while `running` is still false.
  const dmPrepKey = useWork?.((work) => {
    const isCurrentDm = bot !== undefined && effectiveBotSessionId(sessionId, bot, work) === currentPart(bot)
    const entry = isCurrentDm ? dmPreparingOf(work, bot.id) : undefined
    if (!entry) return ''
    const since = typeof entry.since === 'number' && Number.isFinite(entry.since) && entry.since > 0 ? entry.since : 0
    const note = typeof entry.note === 'string' ? entry.note : ''
    return JSON.stringify({ since, note })
  }) ?? ''
  const dmPrep = useMemo(() => (dmPrepKey ? JSON.parse(dmPrepKey) : null), [dmPrepKey])
  const preparing = dmPrep !== null
  const hostWorkRef = useRef(null)
  const hostWork = useWork?.((work) => {
    const entry = running && bot !== undefined ? dmHostWork({ sessionId, bot, work }) : undefined
    const next = selectHostWork(hostWorkRef.current, entry)
    hostWorkRef.current = next
    return next
  }) ?? null
  const hostSeen = useRef({ sessionId, work: null, at: 0 })
  if (hostSeen.current.sessionId !== sessionId || hostSeen.current.work !== hostWork) {
    hostSeen.current = { sessionId, work: hostWork, at: hostWork ? Date.now() : 0 }
  }
  const hostNote = useMemo(() => {
    if (!hostWork) return null
    const note = hostWorkNote(hostWork)
    if (!note) return null
    return {
      ...note,
      ...(hostWork.toolSince !== undefined ? { hostToolSince: hostWork.toolSince } : {}),
      ...(hostWork.since !== undefined ? { hostSince: hostWork.since } : {}),
    }
  }, [hostWork])
  const activeHostNote = hostNote && !isSteerNewer(inputAt, { ...hostNote, source: 'local' }) ? hostNote : null
  const waitingLocal = activeHostNote?.waiting === true
  const liveKey = useLive((state) => {
    const bucket = state[sessionId]
    if (!bucket) return '{}'
    if (waitingLocal) return JSON.stringify(bucket)
    // Outside local-agent subagent wait, `len` is unused — ignore growing char counts
    // so streaming tokens do not trigger 60 extra React commits/sec in ActivityIndicator.
    const compact = {}
    for (const key of Object.keys(bucket)) {
      const entry = bucket[key]
      compact[key] = entry?.text ? { text: true } : entry
    }
    return JSON.stringify(compact)
  })
  const liveEntries = useMemo(() => Object.entries(JSON.parse(liveKey)), [liveKey])
  const entries = useMemo(() => liveEntries.map(([, entry]) => entry), [liveEntries])
  const textEntries = entries.filter(entry => entry.text)
  const streaming = textEntries.length > 0
  const textProgressKey = textEntries.map(entry => `${entry.at ?? 0}:${entry.len ?? 0}`).join('|')
  const [pausedKey, setPausedKey] = useState(null)
  const waitKey = running && streaming && waitingLocal ? `${sessionId}:${textProgressKey}` : null
  const streamPaused = waitKey !== null && pausedKey === waitKey
  useEffect(() => {
    if (waitKey === null) return undefined
    const timer = setTimeout(() => setPausedKey(waitKey), STREAM_PAUSE_MS)
    return () => clearTimeout(timer)
  }, [waitKey])
  // Track the client-side steer boundary when `inputAt` advances while mounted so
  // transcript notes without a host clock (e.g. `agent:*`) are partitioned cleanly
  // into pre-steer vs post-steer regardless of browser/host clock skew.
  const entrySig = entry => JSON.stringify({ ...entry, at: 0 })
  const steerRef = useRef({ sessionId, inputAt: 0, initialized: false, tracked: false, preSteer: new Map() })
  if (steerRef.current.sessionId !== sessionId) {
    steerRef.current = { sessionId, inputAt, initialized: true, tracked: false, preSteer: new Map() }
  } else if (inputAt === 0) {
    steerRef.current = { sessionId, inputAt: 0, initialized: true, tracked: false, preSteer: new Map() }
  } else if (steerRef.current.inputAt !== inputAt) {
    const liveTransition = steerRef.current.initialized
    const preSteer = new Map()
    if (liveTransition) {
      for (const [id, entry] of liveEntries) {
        if (entry?.text || entry?.relay) continue
        const hostAt = validTime(entry?.hostAt)
        if (hostAt !== undefined && hostAt >= inputAt) continue
        preSteer.set(id, entrySig(entry))
      }
    }
    steerRef.current = { sessionId, inputAt, initialized: true, tracked: liveTransition, preSteer }
  }
  const tools = liveEntries
    .filter(([, entry]) => !entry.text)
    .map(([id, entry]) => {
      if (inputAt <= 0 || validTime(entry.hostAt) !== undefined || !steerRef.current.tracked) return entry
      const pre = steerRef.current.preSteer.get(id) === entrySig(entry)
      return { ...entry, ...(pre ? { preSteer: true } : { postSteer: true }) }
    })
    .sort((a, b) => a.at - b.at)
  // Group chats show who is typing on their own while members speak.
  const relaying = tools.some(entry => entry.relay)
  const activeTools = tools.filter(tool => !isSteerNewer(inputAt, { ...tool, source: 'tool' }))
  const selected = pickActivity({ tools: activeTools, localNote: activeHostNote, localAt: hostSeen.current.at, streaming, streamPaused })
  const fgVisible = rowVisible({ running, preparing, streaming, tools: selected ? [selected] : [], relaying, bot, room })
  const visible = moveAt !== 0 || fgVisible
  const prepLabel = preparing ? workPhrase({ tool: 'capabilities', ...(dmPrep.note ? { note: dmPrep.note } : {}) }) : ''
  const want = !visible ? null
    : moveAt !== 0 ? { mode: 'move', key: 'move', label: t('Switching working folder'), state: 'thinking' }
      : preparing
        ? { mode: 'prepare', key: `prepare:${prepLabel}`, label: prepLabel, state: 'working' }
        : isSteerNewer(inputAt, selected)
          ? { mode: 'fg', key: `input:${inputAt}`, pool: PHRASES.thinking, state: 'thinking' }
          : selected
            ? { mode: 'fg', key: selected.label ? `${selected.source}:${selected.label}` : `${selected.source}:working`, label: selected.label, pool: PHRASES.working, state: selected.state ?? 'working' }
            : { mode: 'fg', key: 'thinking', pool: PHRASES.thinking, state: 'thinking' }
  const [shown, setShown] = useState(null)
  const wantKey = want?.key ?? null
  const markState = useRef('thinking')
  if (want) markState.current = want.state
  useEffect(() => {
    if (wantKey === null || shown?.key === wantKey) return undefined
    const make = () => setShown({ key: wantKey, mode: want.mode, text: want.label ?? drawPhrase(want.pool), bg: want.bg ?? null, at: Date.now() })
    // Mode switches (FG <-> BG / folder move / capability preparation) and live status
    // updates apply immediately so the text stays in sync with the avatar and clock.
    const immediate = !shown || shown.mode !== want.mode || want.mode === 'bg' || want.mode === 'prepare'
    const wait = immediate ? 0 : shown.at + PHRASE_HOLD_MS - Date.now()
    if (wait <= 0) { make(); return undefined }
    const timer = setTimeout(make, wait)
    return () => clearTimeout(timer)
  }, [wantKey, shown])
  const [phase, setPhase] = useState(null)
  const endedAt = useRef(0)
  const shift = useRef(null)
  const leaving = useRef(false)
  leaving.current = phase !== null && !visible
  useEffect(() => {
    if (away) { setPhase(null); return undefined }
    if (visible) { setPhase('in'); return undefined }
    setPhase(current => (current === 'in' ? 'out' : current))
    const timer = setTimeout(() => {
      shift.current = document.querySelector('[data-bt-scroll]')?.scrollTop ?? null
      setPhase(current => (current === 'out' ? null : current))
    }, reducedMotion() ? 0 : 140)
    return () => clearTimeout(timer)
  }, [away, visible])
  // Removing the row at a pinned tail moves the transcript down; a tail
  // shift eases that collapse instead of jumping.
  useLayoutEffect(() => {
    if (phase !== null) return
    endedAt.current = Date.now()
    setShown(null)
    const before = shift.current
    shift.current = null
    const scroller = document.querySelector('[data-bt-scroll]')
    if (before === null || !scroller || reducedMotion()) return
    const delta = before - scroller.scrollTop
    if (delta > 0) scroller.querySelector('[data-bt-flow]')?.animate([{ transform: `translateY(${-delta}px)` }, { transform: 'none' }], { duration: 140, easing: 'cubic-bezier(.23,1,.32,1)' })
  }, [phase])
  // Cancelled tools never report a result, so their notes end with the run.
  useEffect(() => { if (!running) actions.clearLive(sessionId) }, [running, sessionId])
  // Only rows that take the activity row's place grow out of it.
  useRowEntrances(() => leaving.current || Date.now() - endedAt.current < 300)
  const host = useRunningHost(!away && (running || moveAt !== 0 || preparing || phase !== null))
  if (!host || phase === null || !shown) return null
  const exiting = phase === 'out'
  const elapsedAt = moveAt !== 0 ? moveAt : preparing ? (dmPrep.since || turnAt || runAt.current) : Math.max(turnAt ?? runAt.current, inputAt)
  const textContent = [
    h('span', { key: `${shown.key}:${shown.at}`, className: 'bt-typing-label' }, h(Shimmer, null, `${shown.text}…`)),
    elapsedAt > 0 ? h(Elapsed, { key: 'time', at: elapsedAt, className: 'bt-typing-time' }) : null,
  ]
  return createPortal(h('div', {
    className: 'bt-typing',
    'data-exiting': exiting ? '' : undefined,
  },
    h('span', { className: 'bt-typing-mark', 'aria-hidden': true },
      bot ? h(BotMark, { bot, size: 28, state: markState.current, live: true, pokeable: true }) : h(RoomAvatar, { room, roster, size: 28 })),
    h('span', { className: 'bt-typing-text', 'aria-hidden': true }, ...textContent)), host)
}
