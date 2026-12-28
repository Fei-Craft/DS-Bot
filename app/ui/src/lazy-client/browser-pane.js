// Keep the workspace builders and their pending/retry state in the lazy panel.
// Closing a document can restore its workspace without loading tabs on the cold path.
import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { BotPanel as SharedBotPanel } from '../../../../ds-bot/src/client/browser-pane.js'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createChunkLoader } from '../retryable-lazy.js'

const loadRightPanelTabs = createChunkLoader(
  () => import('../right-panel-tabs.js'),
  /\/right-panel-tabs(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

// A late/failed chunk must not turn an open workspace into an empty panel.
const pendingLabels = { files: 'Files', terminal: 'Terminal', changes: 'Changes' }
function pendingWorkspaceTabs(panel, entries, collapseFailed, hasSubjectDetails = true) {
  const ids = Array.isArray(panel?.tabs) ? panel.tabs : (panel?.tab ? [panel.tab] : [])
  // Mirror buildWorkspaceTabs without importing its icons into the fallback.
  if (collapseFailed && !ids.some(id => {
    if (typeof id !== 'string') return false
    if (id === 'files' || id === 'terminal') return true
    if (id === 'changes') return panel?.changes
    if (id === 'preview' || id.startsWith('preview:')) {
      const path = panel?.previews?.[id]?.path
      return (typeof path === 'string' && path !== '') ||
        (id === 'preview' && typeof panel.file === 'string' && panel.file !== '')
    }
    return entries.some(entry => typeof entry?.id === 'string' && id === `plugin:${entry.id}` &&
      entry.component && (entry.meta?.teamOnly !== true || hasSubjectDetails))
  })) return EMPTY_LIST
  return ids.filter(id => typeof id === 'string' && id !== '').map(id => {
    const key = pendingLabels[id]
    let label
    if (key) label = t(key)
    else if (id.startsWith('preview')) label = String(panel?.previews?.[id]?.path ?? panel?.file ?? '').split(/[\\/]/).pop() || t('Preview')
    else {
      const raw = entries.find(entry => entry && `plugin:${entry.id}` === id)?.meta?.label
      label = (typeof raw === 'function' ? raw() : raw) ?? id
    }
    return { id, label }
  })
}
const EMPTY_LIST = Object.freeze([])

export function createBotPanel(loadTabs = loadRightPanelTabs) {
  let loaded = null
  // Chromium caches failed import URLs even after the panel unmounts.
  let nextAttempt = 0
  return function BotPanel({ workspace, ...props }) {
    const { panel, pluginEntries = EMPTY_LIST, hasSubjectDetails, localeVersion, onSelect } = workspace ?? {}
    const needsTabs = Boolean(panel?.tab || panel?.tabs?.length || pluginEntries.length)
    const [mod, setMod] = useState(loaded)
    const [exhausted, setExhausted] = useState(false)
    const collapseFailed = exhausted && props.pane?.collapseEmpty && props.pane.view === 'workspace'
    const { panelOpen, refreshNonce } = workspace ?? {}
    const tab = panel?.tab
    const count = panel?.tabs?.length ?? 0
    const plugins = pluginEntries.length
    const previous = useRef(null)
    const burst = useRef(null)
    useEffect(() => {
      if (!needsTabs || mod !== null) {
        setExhausted(false)
        return undefined
      }
      // Keep one request in flight. Multiple user actions during a failed
      // burst buy one more burst, and closing the panel cancels that intent.
      const request = { running: false, queued: false, load }
      async function load() {
        request.running = true
        setExhausted(false)
        do {
          request.queued = false
          for (let remaining = 3; burst.current === request && remaining > 0; remaining--) {
            let next
            try {
              next = loaded ?? await loadTabs(nextAttempt++)
            } catch {
              continue
            }
            if (burst.current === request) {
              loaded = next
              setMod(next)
            }
            return
          }
        } while (burst.current === request && request.queued)
        request.running = false
        if (burst.current === request) setExhausted(true)
      }
      burst.current = request
      void request.load()
      return () => { burst.current = null }
    }, [needsTabs, mod])
    useEffect(() => {
      const prev = previous.current
      previous.current = { needsTabs, panelOpen, tab, count, plugins, refreshNonce }
      const request = burst.current
      if (!request || !prev?.needsTabs || !needsTabs) return
      if (prev.panelOpen && !panelOpen) {
        request.queued = false
        return
      }
      const userAction = panelOpen && (!prev.panelOpen || (tab != null && tab !== prev.tab) ||
        count > prev.count || refreshNonce !== prev.refreshNonce)
      if (request.running) {
        if (userAction) request.queued = true
      } else if (userAction || plugins > prev.plugins) {
        void request.load()
      }
    }, [needsTabs, panelOpen, tab, count, refreshNonce, plugins])
    const tabs = useMemo(
      () => mod ? mod.buildWorkspaceTabs(panel, pluginEntries, { hasSubjectDetails })
        : needsTabs ? pendingWorkspaceTabs(panel, pluginEntries, collapseFailed, hasSubjectDetails) : EMPTY_LIST,
      [mod, needsTabs, collapseFailed, panel, pluginEntries, hasSubjectDetails, localeVersion],
    )
    const menuItems = useMemo(
      () => mod ? mod.buildWorkspacePluginMenuItems(pluginEntries, onSelect, { hasSubjectDetails }) : EMPTY_LIST,
      [mod, pluginEntries, onSelect, hasSubjectDetails, localeVersion],
    )
    const raw = panel?.tab
    const active = raw && tabs.some(tab => tab.id === raw)
      ? raw
      : ((raw === 'preview' || raw?.startsWith('preview:')) && tabs.some(tab => tab.id === 'files')
        ? 'files'
        : (tabs[0]?.id ?? null))
    return h(SharedBotPanel, { ...props, workspace: workspace && { ...workspace, tabs, active, menuItems } })
  }
}
export const BotPanel = createBotPanel()
