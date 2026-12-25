// Desktop-only lazy wrapper for watch-island.js: keeps both WatchIslandPod and
// the events store off the cold-start eager bundle via a single lazy chunk.
import { useEffect, useState } from 'react'
import { createCompactLazy } from './compact-lazy.js'

const EMPTY = Object.freeze({ items: [], active: 0, paused: 0, error: 0, undo: null, visible: false, unavailable: false })
let mod = null
let pending = null
const load = () => mod ? Promise.resolve(mod) : (pending ??= import('../../../../ds-bot/src/client/watch-island.js').then(m => (mod = m), (err) => { pending = null; throw err }))

export function refreshWatches(actions, opts) {
  if (typeof actions?.eventsWatchesList !== 'function') return Promise.resolve(null)
  return mod
    ? mod.refreshWatches(actions, opts)
    : load().then(m => m.refreshWatches(actions, opts), () => null)
}

export function useChatWatches(actions, { sessionId = null, botId = null, roomId = null, revision = 0, alertKey = '', enabled = true } = {}) {
  const [snap, setSnap] = useState(() => (mod ? mod.getEventsSnapshot() : null))
  useEffect(() => {
    if (!enabled || (!botId && !roomId) || typeof actions?.eventsWatchesList !== 'function') return undefined
    let off = null
    let dead = false
    const onMod = (m) => {
      if (dead) return
      off = m.subscribeEventsStore(setSnap)
      setSnap(m.getEventsSnapshot())
      void m.refreshWatches(actions)
    }
    if (mod) onMod(mod)
    else void load().then(onMod, () => {})
    return () => { dead = true; off?.() }
  }, [actions, sessionId, botId, roomId, revision, alertKey, enabled])
  return enabled && mod && snap ? { ...mod.watchesForChat(snap, { botId, roomId }), unavailable: snap.unavailable } : EMPTY
}

export const WatchIslandPod = createCompactLazy({
  name: 'watch-island',
  load,
  chunkPattern: /\/watch-island(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.WatchIslandPod,
  shouldRender: props => ((props?.active || 0) + (props?.paused || 0) + (props?.errorCount || 0)) > 0 || Boolean(props?.undo),
})
