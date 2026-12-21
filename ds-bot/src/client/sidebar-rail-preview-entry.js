// The plugin ships one bundle. Desktop replaces this entry with its retryable
// lazy adapter, keeping the actual import inside the shared sidebar.
import { SidebarRailPreview } from './sidebar-rail-preview.js'
export { SIDEBAR_RAIL_PREVIEW_CSS } from './sidebar-rail-preview.js'

export function createRailPreview() {
  return SidebarRailPreview
}
