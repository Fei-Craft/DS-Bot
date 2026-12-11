// Zero-polling client store and pure view helpers for persistent Watches & Events.
// Shared by Settings → Team → Watches (`events-page.js`) and DynamicIsland (`watch-island.js`).
import { useEffect, useState } from 'react'
import { hostText, t } from './i18n.js'

export const WATCH_KINDS = [
  ['session', 'Bot session'],
  ['room', 'Group chat'],
  ['work', 'Delegated work'],
  ['github', 'GitHub'],
  ['http', 'HTTP'],
  ['folder', 'Folder'],
  ['mail', 'Mail'],
  ['push', 'Local push'],
  ['watchdog', 'Watchdog'],
]

export const WATCH_MODES = [
  ['wake', 'Wake'],
  ['context', 'Context'],
  ['notify', 'Notify'],
]

export const POLLING_KINDS = new Set(['github', 'http', 'folder', 'mail', 'watchdog'])

export function isEventsUnavailableError(error) {
  if (!error || typeof error !== 'object') return false
  const code = String(error.code ?? '')
  if (code === 'bot/not-found' || code === 'HTTP_404' || error.status === 404) return true
  return /unknown endpoint|not[ -]?found/i.test(String(error.message ?? ''))
}

export function kindLabel(kind) {
  const found = WATCH_KINDS.find(([id]) => id === kind)
  return found ? t(found[1]) : String(kind || t('Watch'))
}

export function modeLabel(mode) {
  const found = WATCH_MODES.find(([id]) => id === mode)
  return found ? t(found[1]) : String(mode || '')
}

export function statusLabel(status) {
  switch (status) {
    case 'active': return t('Active')
    case 'paused': return t('Paused')
    case 'error': return t('Error')
    case 'disabled': return t('Disabled')
    case 'completed': return t('Completed')
    default: return String(status || t('Disabled'))
  }
}

export function statusTone(status) {
  switch (status) {
    case 'active': return 'good'
    case 'paused': return 'warn'
    case 'error': return 'error'
    default: return 'muted'
  }
}

export function targetKeyOf(target) {
  if (!target || typeof target !== 'object') return ''
  if (target.kind === 'room' && target.roomId) return `room:${target.roomId}`
  if (target.kind === 'bot' && target.botId) return `bot:${target.botId}`
  return ''
}

export function watchTargetLabel(target, roster) {
  if (!target || typeof target !== 'object') return ''
  if (target.kind === 'room') {
    const room = roster?.roomsById?.[target.roomId]
    return room?.name ?? target.roomId ?? t('a group chat')
  }
  if (target.kind === 'bot') {
    const bot = roster?.byId?.[target.botId]
    return bot?.name ?? target.botId ?? t('a Bot')
  }
  return ''
}

export function watchSourceSummary(watch, roster) {
  const cfg = watch?.config && typeof watch.config === 'object' ? watch.config : {}
  switch (watch?.kind) {
    case 'session': {
      const bot = roster?.byId?.[cfg.botId]
      const who = bot?.name ?? cfg.botId ?? ''
      const ev = Array.isArray(cfg.eventTypes) && cfg.eventTypes.length > 0 ? cfg.eventTypes.join(', ') : (cfg.eventType || '')
      return [who, ev].filter(Boolean).join(' · ')
    }
    case 'room': {
      const room = roster?.roomsById?.[cfg.roomId]
      const name = room?.name ?? cfg.roomId ?? ''
      return [name, cfg.mentionOnly ? t('Mentions only') : ''].filter(Boolean).join(' · ')
    }
    case 'work': {
      const states = Array.isArray(cfg.states) && cfg.states.length > 0 ? cfg.states.join(', ') : ''
      return [cfg.workId ? `#${String(cfg.workId).replace(/^#/, '')}` : '', states].filter(Boolean).join(' · ')
    }
    case 'github': {
      const pr = cfg.prNumber !== undefined && cfg.prNumber !== null && String(cfg.prNumber) !== ''
        ? `#${String(cfg.prNumber).replace(/^#/, '')}`
        : ''
      const signals = Array.isArray(cfg.signals) && cfg.signals.length > 0 ? cfg.signals.join(', ') : ''
      return [[cfg.repo, pr].filter(Boolean).join(' '), signals].filter(Boolean).join(' · ')
    }
    case 'http': {
      let host = String(cfg.url ?? '').trim()
      try {
        if (host) {
          const parsed = new URL(host)
          host = `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
        }
      } catch { /* keep raw url */ }
      return [host, cfg.mode || ''].filter(Boolean).join(' · ')
    }
    case 'folder':
      return [cfg.path, cfg.glob].filter(Boolean).join(' · ')
    case 'mail':
      return [cfg.from, cfg.subject, cfg.folder].filter(Boolean).join(' · ')
    case 'push':
      return [cfg.topic || cfg.channel || ''].filter(Boolean).join(' · ')
    case 'watchdog': {
      const bot = roster?.byId?.[cfg.targetBotId]
      const who = bot?.name ?? cfg.targetBotId ?? ''
      const timeout = Number.isFinite(Number(cfg.timeoutSec)) && Number(cfg.timeoutSec) > 0 ? `${Math.round(Number(cfg.timeoutSec))}s` : ''
      return [who, timeout, cfg.condition].filter(Boolean).join(' · ')
    }
    default:
      return ''
  }
}

export function computeSummary(watches) {
  const list = Array.isArray(watches) ? watches : []
  const byTarget = {}
  let active = 0
  let paused = 0
  let error = 0
  for (const w of list) {
    if (!w || typeof w !== 'object') continue
    if (w.status === 'active') active += 1
    else if (w.status === 'paused') paused += 1
    else if (w.status === 'error') error += 1
    const key = targetKeyOf(w.target)
    if (!key) continue
    const bucket = byTarget[key] ?? { active: 0, paused: 0, lastEventAt: null }
    if (w.status === 'active') bucket.active += 1
    if (w.status === 'paused') bucket.paused += 1
    if (w.lastEventAt && (!bucket.lastEventAt || String(w.lastEventAt) > String(bucket.lastEventAt))) {
      bucket.lastEventAt = w.lastEventAt
    }
    byTarget[key] = bucket
  }
  return { total: list.length, active, paused, error, byTarget }
}

const EMPTY_SUMMARY = Object.freeze({ total: 0, active: 0, paused: 0, error: 0, byTarget: {} })

let state = {
  loaded: false,
  unavailable: false,
  watches: [],
  summary: EMPTY_SUMMARY,
  error: '',
}
let inFlight = null
const listeners = new Set()

function emit(next) {
  state = next
  for (const fn of listeners) fn(state)
}

export function getEventsSnapshot() {
  return state
}

export function subscribeEventsStore(fn) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function resetEventsStore() {
  inFlight = null
  emit({
    loaded: false,
    unavailable: false,
    watches: [],
    summary: EMPTY_SUMMARY,
    error: '',
  })
}

export function publishWatchesPayload(payload) {
  const watches = Array.isArray(payload?.watches) ? payload.watches : []
  const summary = payload?.summary && typeof payload.summary === 'object'
    ? payload.summary
    : computeSummary(watches)
  emit({
    loaded: true,
    unavailable: false,
    watches,
    summary,
    error: '',
  })
  return state
}

export function upsertWatchInStore(watch) {
  if (!watch || typeof watch !== 'object' || !watch.id) return state
  const prev = state.watches
  const idx = prev.findIndex(item => item.id === watch.id)
  const watches = idx >= 0
    ? [...prev.slice(0, idx), watch, ...prev.slice(idx + 1)]
    : [watch, ...prev]
  emit({
    loaded: true,
    unavailable: false,
    watches,
    summary: computeSummary(watches),
    error: '',
  })
  return state
}

export function removeWatchFromStore(id) {
  const watches = state.watches.filter(item => item.id !== id)
  emit({
    loaded: true,
    unavailable: false,
    watches,
    summary: computeSummary(watches),
    error: '',
  })
  return state
}

export function refreshWatches(actions, { retryUnavailable = false } = {}) {
  if (typeof actions?.eventsWatchesList !== 'function') {
    emit({ loaded: true, unavailable: true, watches: [], summary: EMPTY_SUMMARY, error: '' })
    return Promise.resolve(state)
  }
  if (state.unavailable && !retryUnavailable) return Promise.resolve(state)
  if (inFlight) return inFlight
  const request = Promise.resolve(actions.eventsWatchesList())
    .then(
      payload => publishWatchesPayload(payload),
      (failure) => {
        if (isEventsUnavailableError(failure)) {
          emit({ loaded: true, unavailable: true, watches: [], summary: EMPTY_SUMMARY, error: '' })
        } else {
          emit({
            ...state,
            loaded: true,
            unavailable: false,
            error: hostText(failure?.message ?? String(failure)),
          })
        }
        return state
      },
    )
    .finally(() => {
      if (inFlight === request) inFlight = null
    })
  inFlight = request
  return request
}

export function watchesForChat(snapshot, { botId = null, roomId = null } = {}) {
  if (!snapshot || snapshot.unavailable) {
    return { items: [], active: 0, paused: 0, error: 0, visible: false }
  }
  const targetKey = roomId ? `room:${roomId}` : botId ? `bot:${botId}` : ''
  if (!targetKey) return { items: [], active: 0, paused: 0, error: 0, visible: false }
  const matched = (snapshot.watches ?? []).filter((w) => {
    if (!w || typeof w !== 'object') return false
    if (roomId) return w.target?.kind === 'room' && w.target.roomId === roomId
    return w.target?.kind === 'bot' && w.target.botId === botId
  })
  const relevant = matched
    .filter(w => w.status === 'active' || w.status === 'paused' || w.status === 'error')
    .sort((a, b) => {
      const rank = s => (s === 'paused' ? 0 : s === 'error' ? 1 : 2)
      return rank(a.status) - rank(b.status)
    })
  const bucket = snapshot.summary?.byTarget?.[targetKey]
    ?? snapshot.summary?.byTarget?.[roomId ?? botId]
    ?? null
  const active = relevant.length > 0
    ? relevant.filter(w => w.status === 'active').length
    : Number(bucket?.active ?? 0)
  const paused = relevant.length > 0
    ? relevant.filter(w => w.status === 'paused').length
    : Number(bucket?.paused ?? 0)
  const error = relevant.filter(w => w.status === 'error').length
  return {
    items: relevant,
    active,
    paused,
    error,
    visible: active > 0 || paused > 0,
  }
}

// Reactive hook for Settings → Watches (fetches once on mount; zero polling).
export function useEventsStore(actions) {
  const [snap, setSnap] = useState(getEventsSnapshot)
  useEffect(() => {
    const off = subscribeEventsStore(setSnap)
    setSnap(getEventsSnapshot())
    if (typeof actions?.eventsWatchesList === 'function') {
      void refreshWatches(actions)
    }
    return off
  }, [actions])
  return {
    ...snap,
    refresh: () => refreshWatches(actions, { retryUnavailable: true }),
  }
}

// Reactive hook for DynamicIsland (refreshes only on chat switch or host revision bump; zero polling).
export function useChatWatches(actions, { sessionId = null, botId = null, roomId = null, revision = 0, enabled = true } = {}) {
  const [snap, setSnap] = useState(getEventsSnapshot)
  useEffect(() => subscribeEventsStore(setSnap), [])
  useEffect(() => {
    if (!enabled || (!botId && !roomId)) return
    if (typeof actions?.eventsWatchesList !== 'function') return
    void refreshWatches(actions)
  }, [actions, sessionId, botId, roomId, revision, enabled])
  if (!enabled) return { items: [], active: 0, paused: 0, error: 0, visible: false, unavailable: snap.unavailable }
  return { ...watchesForChat(snap, { botId, roomId }), unavailable: snap.unavailable }
}
