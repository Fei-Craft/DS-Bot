// Desktop-only lazy wrapper for work-pause-card.js (~3.4 KB). Only loads when a
// Bot-to-Bot work involving the open Bot is paused, not on cold start.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const EMPTY = []

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/work-pause-card.js'),
  /\/work-pause-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyWorkPauseDock = createRetryableLazy(loadMod, m => m.WorkPauseDock)

export function WorkPauseDock(props) {
  const everActiveRef = useRef(false)
  const bot = props.useRoster(value => value.byId?.[props.sessionId])
  const paused = props.useWork(state => state.paused ?? EMPTY)
  const active = Boolean(bot && paused.some(item => item.from === bot.id || item.to === bot.id))
  if (active) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyWorkPauseDock, props))
}
