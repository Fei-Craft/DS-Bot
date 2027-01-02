// Cold-start key matching and detached Side App tab-key helpers shared between
// the team window (`surface-shortcuts.js`) and the detached Side App window.
// Kept tiny and dependency-free so the main window's first-load bundle never
// pulls detached-window handlers (`side-app-shortcuts.js`).
import { isImeComposing } from '../../../ds-bot/src/client/enter-key.js'

function matchesLetter(event, letter, fallbackCode) {
  const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
  if (/^[a-z]$/.test(key)) return key === letter
  return event.code === fallbackCode
}

function hasPlainMod(event, mac) {
  if (!event || event.defaultPrevented || event.repeat || isImeComposing(event)) return false
  if (event.altKey || event.shiftKey) return false
  return mac ? (Boolean(event.metaKey) && !event.ctrlKey) : (Boolean(event.ctrlKey) && !event.metaKey)
}

export function isSurfaceCloseKeyEvent(event, mac) {
  return hasPlainMod(event, mac) && matchesLetter(event, 'w', 'KeyW')
}

export function isSurfaceReloadKeyEvent(event, mac) {
  return hasPlainMod(event, mac) && matchesLetter(event, 'r', 'KeyR')
}

// Built-in workspace tab the separate Side App window shows: it renders no plugin
// entries and falls back to the first built-in tab when the shared active tab is a plugin.
export function sideAppVisibleWorkspaceTab(panel) {
  if (!panel || typeof panel !== 'object') return null
  const ids = Array.isArray(panel.tabs)
    ? panel.tabs.filter(id => typeof id === 'string' && id !== '')
    : (typeof panel.tab === 'string' && panel.tab !== '' ? [panel.tab] : [])
  const previews = panel.previews && typeof panel.previews === 'object' ? panel.previews : {}
  const eligible = (id) => {
    if (id === 'files' || id === 'terminal') return true
    if (id === 'changes') return Boolean(panel.changes)
    if (id === 'preview') return Boolean(previews.preview?.path) || Boolean(panel.file)
    if (id.startsWith('preview:')) return Boolean(previews[id]?.path)
    return false
  }
  if (typeof panel.tab === 'string' && ids.includes(panel.tab) && eligible(panel.tab)) return panel.tab
  return ids.find(eligible) ?? null
}

// Exact PanelStrip tab key for a closable detached Side App tab, or null when the view
// is not a closable strip tab (`details`, non-destructive detached `side`, or missing id).
export function sideAppCloseTabKey({ view, worker, fileTab, wsTab, browserTab } = {}) {
  if (!view || view === 'details' || view === 'side') return null
  if (view === 'workspace') return wsTab ? `ws:${wsTab}` : null
  if (view === 'worker') return worker ? `worker:${worker}` : null
  if (view === 'browser') return browserTab ? `browser:${browserTab}` : null
  return fileTab ? `file:${fileTab}` : (view === 'canvas' || view === 'reader' ? null : `app:${view}`)
}
