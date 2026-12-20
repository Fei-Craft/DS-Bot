// Desktop-only lazy wrapper for `activity-row.js` (~15 KiB): keeps the live turn
// activity row (MutationObserver/host portal, phrase rotation, tail-shift animation)
// out of the cold-start JS bundle until a session is actually running, preparing
// capabilities, or switching working folders.
import { createElement as h, Suspense, useEffect, useRef, useState } from 'react'
import { dmPreparingOf } from '../../../../ds-bot/src/client/mark.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadActivityRow = createChunkLoader(
  () => import('../../../../ds-bot/src/client/activity-row.js'),
  'activity-row',
)
const LazyActivityIndicator = createRetryableLazy(loadActivityRow, m => m.ActivityIndicator)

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

  useEffect(() => {
    if (active && !latched) setLatched(true)
  }, [active, latched])

  // Match ActivityIndicator's clearLive cleanup even while the lazy chunk has not mounted yet.
  useEffect(() => {
    if (!mounted && !running) actionsRef.current?.clearLive?.(sessionId)
  }, [mounted, running, sessionId])

  if (!mounted) return null
  return h(Suspense, { fallback: null }, h(LazyActivityIndicator, props))
}
