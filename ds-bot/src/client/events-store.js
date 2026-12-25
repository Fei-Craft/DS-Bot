// Zero-polling client store for persistent Watches & Events.
// Shared by Settings → Team → Watches (`events-page.js`) and DynamicIsland (`watch-island.js`).
import { useEffect, useState } from 'react'
import { hostText } from './i18n.js'

export const UNAVAILABLE_RETRY_COOLDOWN_MS = 60_000
export const DISABLED_UNDO_MS = 6_000

// Only treat host-lacks-events-endpoint errors as feature unavailability; unrelated
// `bot/not-found` errors (e.g. "Unknown Bot", "Event not found") must surface normally.
export function isEventsUnavailableError(error) {
  if (!error || typeof error !== 'object') return false
  const code = String(error.code ?? '').trim()
  const message = String(error.message ?? '').trim()
  if (code === 'HTTP_404') return true
  if (/unknown endpoint\b/i.test(message)) return true
  if (error.status === 404 && (code === '' || message === '')) return true
  if (code === 'bot/not-found' && message === '') return true
  return false
}

// Remote clients receive `bot/refused` ("Events management is available on the host
// desktop only"); back off auto-refreshes without mislabeling the host as lacking events.
export function isEventsRefusedError(error) {
  if (!error || typeof error !== 'object') return false
  return String(error.code ?? '').trim() === 'bot/refused'
}

export function targetKeyOf(target) {
  if (!target || typeof target !== 'object') return ''
  if (target.kind === 'room' && target.roomId) return `room:${target.roomId}`
  if (target.kind === 'bot' && target.botId) return `bot:${target.botId}`
  return ''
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
    const bucket = byTarget[key] ?? { active: 0, paused: 0, error: 0, lastEventAt: null }
    if (w.status === 'active') bucket.active += 1
    if (w.status === 'paused') bucket.paused += 1
    if (w.status === 'error') bucket.error += 1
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
  disabledUndo: null,
}
let inFlight = null
let pendingRefresh = null
let pendingRefreshPromise = null
let pendingRefreshResolve = null
let mutationEpoch = 0
let resetEpoch = 0
let unavailableAt = 0
let unavailableActions = null
let refusedAt = 0
let refusedActions = null
let disabledUndoTimer = null
const listeners = new Set()

function emit(next) {
  state = next
  for (const fn of listeners) fn(state)
}

function clearPendingRefresh(resolveWith = null) {
  pendingRefresh = null
  const resolvePending = pendingRefreshResolve
  pendingRefreshPromise = null
  pendingRefreshResolve = null
  if (resolvePending && resolveWith !== null) resolvePending(resolveWith)
}

function clearUndoTimer() {
  if (disabledUndoTimer !== null) {
    clearTimeout(disabledUndoTimer)
    disabledUndoTimer = null
  }
}

export function getEventsSnapshot() {
  return state
}

export function subscribeEventsStore(fn) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function resetEventsStore() {
  mutationEpoch += 1
  resetEpoch += 1
  inFlight = null
  unavailableAt = 0
  unavailableActions = null
  refusedAt = 0
  refusedActions = null
  clearUndoTimer()
  emit({
    loaded: false,
    unavailable: false,
    watches: [],
    summary: EMPTY_SUMMARY,
    error: '',
    disabledUndo: null,
  })
  clearPendingRefresh(state)
}

export function setDisabledWatchUndo(entry, { ttlMs = DISABLED_UNDO_MS } = {}) {
  clearUndoTimer()
  if (!entry || !entry.id) {
    if (state.disabledUndo !== null) emit({ ...state, disabledUndo: null })
    return state
  }
  const normalized = {
    id: String(entry.id),
    name: String(entry.name ?? ''),
    targetKey: String(entry.targetKey ?? ''),
    ...(entry.error ? { error: String(entry.error) } : {}),
  }
  emit({ ...state, disabledUndo: normalized })
  if (ttlMs > 0 && typeof setTimeout === 'function') {
    disabledUndoTimer = setTimeout(() => {
      disabledUndoTimer = null
      if (state.disabledUndo?.id === normalized.id) {
        emit({ ...state, disabledUndo: null })
      }
    }, ttlMs)
    disabledUndoTimer?.unref?.()
  }
  return state
}

export function pauseDisabledWatchUndoTimer(id = null) {
  if (state.disabledUndo === null) return state
  if (id !== null && state.disabledUndo.id !== id) return state
  clearUndoTimer()
  return state
}

export function clearDisabledWatchUndo(id = null) {
  if (state.disabledUndo === null) return state
  if (id !== null && state.disabledUndo.id !== id) return state
  clearUndoTimer()
  emit({ ...state, disabledUndo: null })
  return state
}

export function publishWatchesPayload(payload) {
  mutationEpoch += 1
  unavailableAt = 0
  unavailableActions = null
  refusedAt = 0
  refusedActions = null
  const watches = Array.isArray(payload?.watches) ? payload.watches : []
  const summary = payload?.summary && typeof payload.summary === 'object'
    ? payload.summary
    : computeSummary(watches)
  let disabledUndo = state.disabledUndo
  if (disabledUndo !== null) {
    const matched = watches.find(item => item && item.id === disabledUndo.id)
    if (!matched || matched.enabled === true || matched.status === 'active') {
      clearUndoTimer()
      disabledUndo = null
    }
  }
  emit({
    loaded: true,
    unavailable: false,
    watches,
    summary,
    error: '',
    disabledUndo,
  })
  return state
}

export function upsertWatchInStore(watch) {
  if (!watch || typeof watch !== 'object' || !watch.id) return state
  mutationEpoch += 1
  unavailableAt = 0
  unavailableActions = null
  refusedAt = 0
  refusedActions = null
  const prev = state.watches
  const idx = prev.findIndex(item => item.id === watch.id)
  const watches = idx >= 0
    ? [...prev.slice(0, idx), watch, ...prev.slice(idx + 1)]
    : [watch, ...prev]
  let disabledUndo = state.disabledUndo
  if (disabledUndo && disabledUndo.id === watch.id && (watch.enabled === true || watch.status === 'active')) {
    clearUndoTimer()
    disabledUndo = null
  }
  emit({
    loaded: true,
    unavailable: false,
    watches,
    summary: computeSummary(watches),
    error: '',
    disabledUndo,
  })
  return state
}

export function removeWatchFromStore(id) {
  mutationEpoch += 1
  const watches = state.watches.filter(item => item.id !== id)
  let disabledUndo = state.disabledUndo
  if (disabledUndo && disabledUndo.id === id) {
    clearUndoTimer()
    disabledUndo = null
  }
  emit({
    loaded: true,
    unavailable: false,
    watches,
    summary: computeSummary(watches),
    error: '',
    disabledUndo,
  })
  return state
}

export function refreshWatches(actions, opts = {}) {
  const { retryUnavailable = false, cooldownMs = UNAVAILABLE_RETRY_COOLDOWN_MS } = opts
  const hasExplicitNow = Object.prototype.hasOwnProperty.call(opts, 'nowMs')
  const nowMs = hasExplicitNow ? opts.nowMs : Date.now()
  if (typeof actions?.eventsWatchesList !== 'function') {
    mutationEpoch += 1
    inFlight = null
    unavailableAt = nowMs
    unavailableActions = actions ?? null
    clearUndoTimer()
    emit({ loaded: true, unavailable: true, watches: [], summary: EMPTY_SUMMARY, error: '', disabledUndo: null })
    clearPendingRefresh(state)
    return Promise.resolve(state)
  }
  if (state.unavailable && !retryUnavailable) {
    const sameActions = actions === unavailableActions
    const coolingDown = sameActions && unavailableAt > 0 && (nowMs - unavailableAt) < cooldownMs
    if (coolingDown) return Promise.resolve(state)
  }
  if (!retryUnavailable && refusedAt > 0 && actions === refusedActions && (nowMs - refusedAt) < cooldownMs) {
    return Promise.resolve(state)
  }
  if (inFlight) {
    pendingRefresh = {
      actions,
      opts: {
        retryUnavailable: Boolean(pendingRefresh?.opts?.retryUnavailable || retryUnavailable),
        cooldownMs,
        ...(hasExplicitNow ? { nowMs } : {}),
      },
    }
    if (!pendingRefreshPromise) {
      pendingRefreshPromise = new Promise((resolve) => {
        pendingRefreshResolve = resolve
      })
    }
    return pendingRefreshPromise
  }
  const startEpoch = mutationEpoch
  const startResetEpoch = resetEpoch
  let raw
  try {
    raw = actions.eventsWatchesList()
  } catch (failure) {
    raw = Promise.reject(failure)
  }
  const request = Promise.resolve(raw)
    .then(
      (payload) => {
        if (resetEpoch !== startResetEpoch || mutationEpoch !== startEpoch) return state
        return publishWatchesPayload(payload)
      },
      (failure) => {
        if (resetEpoch !== startResetEpoch || mutationEpoch !== startEpoch) return state
        mutationEpoch += 1
        if (isEventsUnavailableError(failure)) {
          unavailableAt = nowMs
          unavailableActions = actions
          refusedAt = 0
          refusedActions = null
          clearUndoTimer()
          emit({ loaded: true, unavailable: true, watches: [], summary: EMPTY_SUMMARY, error: '', disabledUndo: null })
        } else {
          if (isEventsRefusedError(failure)) {
            refusedAt = nowMs
            refusedActions = actions
          }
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
    .then((result) => {
      if (inFlight === request) inFlight = null
      if (resetEpoch === startResetEpoch && pendingRefresh) {
        const next = pendingRefresh
        const resolvePending = pendingRefreshResolve
        pendingRefresh = null
        pendingRefreshPromise = null
        pendingRefreshResolve = null
        const trailing = refreshWatches(next.actions, next.opts)
        if (resolvePending) {
          void trailing.then(resolvePending, () => resolvePending(state))
        }
      }
      return result
    })
  inFlight = request
  return request
}

export function watchesForChat(snapshot, { botId = null, roomId = null } = {}) {
  if (!snapshot || snapshot.unavailable) {
    return { items: [], active: 0, paused: 0, error: 0, undo: null, visible: false }
  }
  const targetKey = roomId ? `room:${roomId}` : botId ? `bot:${botId}` : ''
  if (!targetKey) return { items: [], active: 0, paused: 0, error: 0, undo: null, visible: false }
  const matched = (snapshot.watches ?? []).filter((w) => {
    if (!w || typeof w !== 'object') return false
    if (roomId) return w.target?.kind === 'room' && w.target.roomId === roomId
    return w.target?.kind === 'bot' && w.target.botId === botId
  })
  const relevant = matched
    .filter(w => w.status === 'active' || w.status === 'paused' || w.status === 'error')
    .sort((a, b) => {
      const rank = s => (s === 'error' ? 0 : s === 'paused' ? 1 : 2)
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
  const error = relevant.length > 0
    ? relevant.filter(w => w.status === 'error').length
    : Number(bucket?.error ?? 0)
  const undo = snapshot.disabledUndo && snapshot.disabledUndo.targetKey === targetKey
    ? snapshot.disabledUndo
    : null
  return {
    items: relevant,
    active,
    paused,
    error,
    undo,
    visible: active > 0 || paused > 0 || error > 0 || Boolean(undo),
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

// Reactive hook for DynamicIsland (refreshes on chat switch, host revision, or event-alert inbox changes; zero polling).
export function useChatWatches(actions, { sessionId = null, botId = null, roomId = null, revision = 0, alertKey = '', enabled = true } = {}) {
  const [snap, setSnap] = useState(getEventsSnapshot)
  useEffect(() => subscribeEventsStore(setSnap), [])
  useEffect(() => {
    if (!enabled || (!botId && !roomId)) return
    if (typeof actions?.eventsWatchesList !== 'function') return
    void refreshWatches(actions)
  }, [actions, sessionId, botId, roomId, revision, alertKey, enabled])
  if (!enabled) return { items: [], active: 0, paused: 0, error: 0, undo: null, visible: false, unavailable: snap.unavailable }
  return { ...watchesForChat(snap, { botId, roomId }), unavailable: snap.unavailable }
}
