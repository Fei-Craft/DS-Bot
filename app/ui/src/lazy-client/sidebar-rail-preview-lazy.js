// The expanded desktop sidebar never mounts the preview. Vite extracts the
// real styles through SIDEBAR_CSS even before this chunk is requested.
import { createCompactLazy } from './compact-lazy.js'

export const SIDEBAR_RAIL_PREVIEW_CSS = ''

export function createRailPreview(load) {
  return createCompactLazy({
    name: 'sidebar-rail-preview',
    load,
    chunkPattern: 'sidebar-rail-preview',
    pick: mod => mod.SidebarRailPreview,
  })
}
