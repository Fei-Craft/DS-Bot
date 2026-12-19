// Desktop-only lazy wrapper for bot-controls.js so Bot DM inline pickers
// (ModelMenu, PermissionPicker, WorkingFolders) stay out of the eager cold-start bundle.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadBotControls = createChunkLoader(
  () => import('../bot-controls.js'),
  'bot-controls',
)

const LazyBotControls = createRetryableLazy(loadBotControls, m => m.BotControls)

export function BotControls(props) {
  if (!props?.bot) return null
  return h(Suspense, { fallback: null }, h(LazyBotControls, props))
}
