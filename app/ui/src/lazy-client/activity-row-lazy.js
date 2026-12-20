// Desktop-only lazy wrapper for `activity-row.js` (~15 KiB): keeps the live turn
// activity row (MutationObserver/host portal, phrase rotation, tail-shift animation)
// out of the cold-start JS bundle until a session is actually running, preparing
// capabilities, or switching working folders.
import { createElement as h, Suspense, useEffect, useRef, useState } from 'react'
import { dmPreparingOf } from '../../../../ds-bot/src/client/mark.js'
import { ChatErrorBoundary } from '../error-boundary.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

let loadFailed = false
let loadEpoch = 0
const baseLoadActivityRow = createChunkLoader(
  () => import('../../../../ds-bot/src/client/activity-row.js'),
  'activity-row',
)
const loadActivityRow = (attempt = 0) => {
  const gen = loadEpoch
  return Promise.resolve()
    .then(() => baseLoadActivityRow(attempt))
    .then(
      (mod) => {
        if (gen === loadEpoch) loadFailed = false
        return mod
      },
      (err) => {
        if (gen === loadEpoch) loadFailed = true
        throw err
      },
    )
}
const LazyActivityIndicator = createRetryableLazy(loadActivityRow, m => m.ActivityIndicator)
const resetActivityRow = () => {
  loadEpoch += 1
  loadFailed = false
  LazyActivityIndicator.reset()
}

export function ActivityIndicator(props) {
  const { sessionId, away = false, useRoster, useSessionStatus, useWork, actions } = props
  const roster = useRoster?.(value => value)
  const bot = roster?.byId?.[sessionId]
  const room = roster?.roomsById?.[sessionId]
  const running = useSessionStatus?.(map => map?.get?.(sessionId)?.running === true) === true
  const moving = useWork?.((work) => {
    const entry = bot !== undefined ? work?.bots?.[bot.id]
      : room !== undefined ? work?.rooms?.[room.id]?.find(item => item.self === true) : undefined
    return entry?.switching === true && entry.folder === true && entry.roomId === undefined && entry.since > 0
  }) === true
  const preparing = useWork?.(work => Boolean(bot !== undefined && dmPreparingOf(work, bot.id))) === true
  const active = !away && (running || moving || preparing)
  const [latched, setLatched] = useState(() => active || LazyActivityIndicator.isLoaded?.() === true)
  const mounted = latched || active

  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const attemptedRef = useRef(false)
  const lastSessionRef = useRef(sessionId)
  if (lastSessionRef.current !== sessionId) {
    lastSessionRef.current = sessionId
    attemptedRef.current = false
  }

  useEffect(() => {
    if (active && !latched) setLatched(true)
  }, [active, latched])

  useEffect(() => () => {
    if (loadFailed) resetActivityRow()
  }, [])

  // Match ActivityIndicator's clearLive cleanup even while the lazy chunk has not mounted yet.
  useEffect(() => {
    if (!mounted && !running) actionsRef.current?.clearLive?.(sessionId)
  }, [mounted, running, sessionId])

  if (!mounted) {
    attemptedRef.current = false
    return null
  }
  if (loadFailed && !attemptedRef.current) resetActivityRow()
  attemptedRef.current = true
  return h(
    ChatErrorBoundary,
    { name: 'activity-row', variant: 'compact', resetKey: sessionId, onRetry: resetActivityRow, actions },
    h(Suspense, { fallback: null }, h(LazyActivityIndicator, props)),
  )
}
ActivityIndicator.reset = resetActivityRow
