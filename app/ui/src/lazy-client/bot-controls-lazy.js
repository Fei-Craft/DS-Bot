// Desktop-only lazy wrapper for bot-controls.js so Bot DM inline pickers
// (ModelMenu, PermissionPicker, WorkingFolders) stay out of the eager cold-start bundle.
import { createElement as h, Suspense, useEffect, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

let loadFailed = false
const baseLoadBotControls = createChunkLoader(
  () => import('../bot-controls.js'),
  'bot-controls',
)
const loadBotControls = (attempt = 0) => Promise.resolve()
  .then(() => baseLoadBotControls(attempt))
  .then(
    (mod) => {
      loadFailed = false
      return mod
    },
    (err) => {
      loadFailed = true
      throw err
    },
  )
const LazyBotControls = createRetryableLazy(loadBotControls, m => m.BotControls)

export function BotControls(props) {
  const attemptedRef = useRef(false)
  useEffect(() => () => {
    if (loadFailed) {
      loadFailed = false
      LazyBotControls.reset()
    }
  }, [])
  if (!props?.bot) {
    attemptedRef.current = false
    return null
  }
  if (loadFailed && !attemptedRef.current) {
    loadFailed = false
    LazyBotControls.reset()
  }
  attemptedRef.current = true
  return h(Suspense, { fallback: null }, h(LazyBotControls, props))
}
BotControls.reset = () => {
  if (!loadFailed && LazyBotControls.isLoaded()) return
  loadFailed = false
  LazyBotControls.reset()
}
