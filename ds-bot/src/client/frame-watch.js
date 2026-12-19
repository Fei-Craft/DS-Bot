// The DOM side of the frame layout in frame-layout.js: measuring the shell's
// sidebar track in DSH plugin mode. Shared center-column layout lives in `chat-room.js`.
import { nextCollapsedWidth, trackRoom } from './frame-layout.js'
import { chatRoom, registerHostCollapsed } from './chat-room.js'
import { RIGHTBAR_ATTRIBUTES } from './right-panel.js'

export { chatRoom }

const DESKTOP_SIDEBAR_SURFACE = '.dshDesktopSidebarSurface'

export const isDshDrawerLayout = (column = typeof document === 'undefined' ? null : document.querySelector('[class*="_sidebarCol"]')) => {
  if (typeof document === 'undefined') return false
  if (document.documentElement?.getAttribute?.('data-dsh-app-layout') === 'drawer') return true
  if (column) return Boolean(column.closest?.('[data-sidebar-drawer]'))
  return Boolean(document.querySelector?.('[data-sidebar-drawer]'))
}

// True only when DSH Web's narrow overlay drawer is actively open (e.g. clicking
// "Back to DS Bot" from inside it in Classic Agent mode), excluding mobile shells
// that own layout via :root[data-dsh-app-layout="drawer"].
export const hasOpenDshDrawer = () => {
  if (typeof document === 'undefined') return false
  if (document.documentElement?.getAttribute?.('data-dsh-app-layout') === 'drawer') return false
  return Boolean(document.querySelector?.('[data-sidebar-drawer]:not([data-sidebar-collapsed])'))
}

function reservesTrack(track) {
  const position = typeof getComputedStyle === 'function' ? getComputedStyle(track).position : ''
  return position !== 'absolute' && position !== 'fixed'
}

export const sidebarTrackWidth = (column = typeof document === 'undefined' ? null : document.querySelector('[class*="_sidebarCol"]')) => {
  if (!column) return null
  // Desktop's inner icon rail can stay 56px wide while the grid track changes.
  const track = column.closest?.(DESKTOP_SIDEBAR_SURFACE) ?? column
  // A drawer overlays the grid; its visible strip does not reserve a track.
  if (!reservesTrack(track)) return 0
  return trackRoom(track.getBoundingClientRect())
}

// The shell frame marks itself [data-sidebar-collapsed]; null when no collapsible
// desktop sidebar column exists (absent column or mobile/drawer layout).
export const dshCollapsed = (column = typeof document === 'undefined' ? null : document.querySelector('[class*="_sidebarCol"]')) => {
  if (typeof document === 'undefined') return null
  if (!column || isDshDrawerLayout(column)) return null
  return Boolean(column.closest?.('[data-sidebar-collapsed]'))
}

// The track the collapsed shell sidebar keeps: nothing under a frameless window
// (Windows title bar, macOS desktop), its icon rail elsewhere.
export const collapsedTrackWidth = () =>
  document.documentElement.hasAttribute('data-windows-titlebar') || document.documentElement.dataset.platform === 'darwin' ? 0 : 56

// The shell can resize either track without resizing the window.
const RIGHT_COLUMN = '[data-rightbar-col]'
const COLUMNS = `[class*="_sidebarCol"],[class*="_centerCol"],${DESKTOP_SIDEBAR_SURFACE},${RIGHT_COLUMN}`

export function installFrameWatch(frame) {
  const offCollapsed = registerHostCollapsed(() => dshCollapsed())
  let collapsedWidth = collapsedTrackWidth()
  let raf = 0
  const watched = new Set()
  let sidebarColumn = null
  let rightColumn = null
  let scanned = false
  let added = false
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => schedule()) : null
  const read = () => {
    // While the shell slides its sidebar (data-animating on the frame) the
    // track reports in-between widths: keep the last settled ones. The viewport
    // and the collapsed flag still update; the observer refires when the flag
    // clears, so the settled width lands then.
    const column = sidebarColumn?.isConnected ? sidebarColumn : (sidebarColumn = document.querySelector('[class*="_sidebarCol"]'))
    const drawerLayout = isDshDrawerLayout(column)
    const hasDesktopSidebar = column !== null && !drawerLayout
    const animating = hasDesktopSidebar && column.closest?.('[data-animating]') != null
    const width = animating ? null : (hasDesktopSidebar ? sidebarTrackWidth(column) : null)
    const collapsed = hasDesktopSidebar ? Boolean(column.closest?.('[data-sidebar-collapsed]')) : null
    collapsedWidth = nextCollapsedWidth({ measured: width, collapsed, animating, last: collapsedWidth })
    // Only docked previews consume layout width. Overlay and fullscreen panels do not.
    const reserved = rightColumn?.isConnected && reservesTrack(rightColumn) && !rightColumn.closest('[data-rightbar-collapsed],[data-rightbar-fullscreen]')
      ? rightColumn.getBoundingClientRect().width : 0
    frame.set((state) => {
      const next = {
        ...state,
        viewport: Math.max(0, window.innerWidth - reserved),
        collapsedWidth,
        collapsed,
        hasDesktopSidebar,
        drawerLayout,
      }
      return state.viewport === next.viewport
        && state.collapsedWidth === next.collapsedWidth
        && state.collapsed === next.collapsed
        && state.hasDesktopSidebar === next.hasDesktopSidebar
        && state.drawerLayout === next.drawerLayout
        ? state
        : next
    })
  }
  // Scanning a long chat's DOM for the columns costs more than the read, so the
  // scan runs once on mount, when a watched column disconnects, or when a
  // mutation added a matching column (even when the shell only mounts 0 or 1).
  const measure = () => {
    let scan = !scanned || added
    added = false
    for (const column of watched) {
      if (!column.isConnected) {
        watched.delete(column)
        observer?.unobserve(column)
        if (column === sidebarColumn) sidebarColumn = null
        if (column === rightColumn) rightColumn = null
        scan = true
      }
    }
    if (scan) {
      scanned = true
      for (const column of document.querySelectorAll(COLUMNS)) {
        if (!watched.has(column)) { watched.add(column); observer?.observe(column) }
        if (column.matches?.('[class*="_centerCol"]') && !column.hasAttribute('data-bt-center')) {
          column.setAttribute('data-bt-center', '')
        }
        if (!sidebarColumn?.isConnected && column.matches?.('[class*="_sidebarCol"]')) sidebarColumn = column
        if (column.matches?.(RIGHT_COLUMN)) rightColumn = column
      }
    }
    read()
  }
  const schedule = () => {
    if (raf === 0) raf = requestAnimationFrame(() => { raf = 0; measure() })
  }
  const addsColumn = (record) => [...record.addedNodes].some(node => node?.nodeType === 1 && (node.matches?.(COLUMNS) || node.querySelector?.(COLUMNS) !== null))
  const relevant = (records) => {
    let hit = false
    for (const record of records) {
      if (record.type === 'attributes') { hit = true; continue }
      const target = record.target
      if (target?.nodeType === 1 && target.closest?.('[data-chat-flow],[data-composer-card]')) continue
      hit = true
      if (!added && addsColumn(record)) added = true
    }
    return hit
  }
  measure()
  const mutations = new MutationObserver((records) => { if (relevant(records)) schedule() })
  mutations.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-sidebar-collapsed', 'data-animating', 'data-sidebar-drawer', 'data-dsh-app-layout', ...RIGHTBAR_ATTRIBUTES] })
  window.addEventListener('resize', schedule)
  return () => {
    offCollapsed()
    cancelAnimationFrame(raf)
    mutations.disconnect()
    observer?.disconnect()
    window.removeEventListener('resize', schedule)
  }
}
