// Desktop-only lazy proxy for `ds-bot/src/client/activity-row.js` (~8 KB ActivityIndicator):
// stays dormant while a session is idle (no eager chunk request) and isolates chunk load
// failures inside a local compact ChatErrorBoundary with working Retry reset.
import { createElement as h, useRef } from 'react'
import { dmPreparingOf } from '../../../../ds-bot/src/client/mark.js'
import { createCompactLazy } from './compact-lazy.js'

const useNoop = () => undefined

const LazyActivityIndicator = createCompactLazy({
  name: 'activity-row',
  load: () => import('../../../../ds-bot/src/client/activity-row.js'),
  chunkPattern: 'activity-row',
  pick: m => m.ActivityIndicator,
})

export function ActivityIndicator(props) {
  const { sessionId, away = false, useRoster, useSessionStatus, useLive, useWork } = props ?? {}
  const botId = (useRoster ?? useNoop)(r => r?.byId?.[sessionId]?.id)
  const roomId = (useRoster ?? useNoop)(r => r?.roomsById?.[sessionId]?.id)
  const running = (useSessionStatus ?? useNoop)(map => map?.get?.(sessionId)?.running === true) === true
  const hasWork = (useWork ?? useNoop)((work) => {
    if (botId !== undefined) {
      const entry = work?.bots?.[botId]
      if (entry?.switching === true && entry.folder === true && entry.roomId === undefined) return true
      if (dmPreparingOf(work, botId) !== undefined) return true
    }
    if (roomId !== undefined) {
      const self = work?.rooms?.[roomId]?.find?.(item => item.self === true)
      if (self?.switching === true && self.folder === true && self.roomId === undefined) return true
    }
    return false
  }) === true
  const hasLive = (useLive ?? useNoop)(state => Object.keys(state?.[sessionId] ?? {}).length > 0) === true
  const everActiveRef = useRef(false)
  if (!away && (running || hasWork || hasLive)) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(LazyActivityIndicator, props)
}

ActivityIndicator.reset = LazyActivityIndicator.reset
