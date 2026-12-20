// Keep tab construction in the panel chunk. Closing a document can return to
// the workspace synchronously without putting its tab builders on the cold path.
import { createElement as h, useMemo } from 'react'
import { BotPanel as SharedBotPanel } from '../../../../ds-bot/src/client/browser-pane.js'
import { buildWorkspacePluginMenuItems, buildWorkspaceTabs } from '../right-panel-tabs.js'

export function BotPanel({ workspace, ...props }) {
  const { panel, pluginEntries, hasSubjectDetails, localeVersion, onSelect } = workspace
  const tabs = useMemo(
    () => buildWorkspaceTabs(panel, pluginEntries, { hasSubjectDetails }),
    [panel, pluginEntries, hasSubjectDetails, localeVersion],
  )
  const menuItems = useMemo(
    () => buildWorkspacePluginMenuItems(pluginEntries, onSelect, { hasSubjectDetails }),
    [pluginEntries, onSelect, hasSubjectDetails, localeVersion],
  )
  const raw = panel?.tab
  const active = raw && tabs.some(tab => tab.id === raw)
    ? raw
    : ((raw === 'preview' || raw?.startsWith('preview:')) && tabs.some(tab => tab.id === 'files')
      ? 'files'
      : (tabs[0]?.id ?? null))
  return h(SharedBotPanel, { ...props, workspace: { ...workspace, tabs, active, menuItems } })
}
