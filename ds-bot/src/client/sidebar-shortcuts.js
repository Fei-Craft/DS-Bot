import { ClockIcon, ConnectorIcon, GaugeIcon, PlugIcon, SlidersIcon } from './icons.js'
import { createSource } from './sources.js'

const STORAGE_KEY = 'ds-bot.sidebar-shortcuts'
const DEFAULT_SHORTCUTS = ['plugins', 'usage']
const SHORTCUTS = [
  { id: 'plugins', label: 'Plugins', Icon: PlugIcon, available: actions => actions.hasPlugins?.(), open: actions => actions.openPlugins() },
  { id: 'usage', label: 'Usage', Icon: GaugeIcon, open: actions => actions.openSettings('usage') },
  { id: 'models', label: 'Models and API keys', Icon: SlidersIcon, available: actions => typeof actions.openModels === 'function', open: actions => actions.openModels() },
  { id: 'connectors', label: 'Connectors', Icon: ConnectorIcon, open: actions => actions.openConnectors() },
  { id: 'schedules', label: 'Scheduled tasks', Icon: ClockIcon, open: actions => (typeof actions.selectPanel === 'function' ? actions.selectPanel('schedules') : actions.openSettings('schedules')) },
]
const IDS = new Set(SHORTCUTS.map(item => item.id))
export const availableSidebarShortcuts = actions => SHORTCUTS.filter(item => !item.available || item.available(actions))

const validShortcuts = ids => [...new Set(ids.filter(id => IDS.has(id)))]

function readSidebarShortcuts(fallback = DEFAULT_SHORTCUTS) {
  try {
    const stored = JSON.parse(globalThis.localStorage.getItem(STORAGE_KEY))
    if (Array.isArray(stored)) return validShortcuts(stored)
  } catch { return fallback }
  return DEFAULT_SHORTCUTS
}

export const sidebarShortcuts = createSource(readSidebarShortcuts())

globalThis.addEventListener?.('storage', event => {
  if ((event.key === STORAGE_KEY || event.key === null) && event.storageArea === globalThis.localStorage) {
    sidebarShortcuts.set(readSidebarShortcuts())
  }
})

export function saveSidebarShortcuts(update) {
  const current = readSidebarShortcuts(sidebarShortcuts.getSnapshot())
  const updated = update(current)
  if (updated === current) return
  const next = validShortcuts(updated)
  try { globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(next)) } catch {}
  sidebarShortcuts.set(next)
}

export function resetSidebarShortcuts() {
  saveSidebarShortcuts(() => DEFAULT_SHORTCUTS)
}
