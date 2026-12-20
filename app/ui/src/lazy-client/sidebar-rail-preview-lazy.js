// The expanded desktop sidebar never mounts the preview. Vite extracts the
// real styles through SIDEBAR_CSS even before this chunk is requested.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export const SIDEBAR_RAIL_PREVIEW_CSS = ''

const loadPreview = createChunkLoader(
  () => import('../../../../ds-bot/src/client/sidebar-rail-preview.js'),
  'sidebar-rail-preview',
)
const LazyPreview = createRetryableLazy(loadPreview, mod => mod.SidebarRailPreview)

export function SidebarRailPreview(props) {
  return h(Suspense, { fallback: null }, h(LazyPreview, props))
}
