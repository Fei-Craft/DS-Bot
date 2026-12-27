// Keep the workspace builders and their pending/retry state in the lazy panel.
// Closing a document can restore its workspace without loading tabs on the cold path.
import { createElement as h, useEffect, useMemo, useState } from 'react'
import { BotPanel as SharedBotPanel } from '../../../../ds-bot/src/client/browser-pane.js'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createChunkLoader } from '../retryable-lazy.js'

const loadRightPanelTabs = createChunkLoader(
  () => import('../right-panel-tabs.js'),
  /\/right-panel-tabs(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

// A late/failed chunk must not turn an open workspace into an empty panel.
const pendingLabels = { files: 'Files', terminal: 'Terminal', changes: 'Changes' }
function pendingWorkspaceTabs(panel, entries, collapseFailed) {
  const ids = Array.isArray(panel?.tabs) ? panel.tabs : (panel?.tab ? [panel.tab] : [])
  // The real builder always retains these tabs. A failed import cannot prove the workspace empty.
  if (collapseFailed && !ids.some(id => id === 'files' || id === 'terminal' || (id === 'changes' && panel?.changes))) return EMPTY_LIST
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
    useEffect(() => {
      if (!needsTabs) setExhausted(false)
      if (!needsTabs || mod !== null) return undefined
      let active = true
      const load = async () => {
        for (let remaining = 3; active && remaining > 0; remaining--) {
          let next
          try {
            next = loaded ?? await loadTabs(nextAttempt++)
          } catch {
            // Keep placeholders after this burst until tabs are needed again.
            continue
          }
          if (active) {
            loaded = next
            setMod(next)
          }
          return
        }
        // A temporary restore can give up, but keep a user-opened workspace intact.
        if (active) setExhausted(true)
      }
      void load()
      return () => { active = false }
    }, [needsTabs, mod])
    const tabs = useMemo(
      () => mod ? mod.buildWorkspaceTabs(panel, pluginEntries, { hasSubjectDetails })
        : needsTabs ? pendingWorkspaceTabs(panel, pluginEntries, collapseFailed) : EMPTY_LIST,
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
