// A plugin of the catalog in words, and which ones the user sees: shared by the Plugins page
// and the Settings input, which names plugins without loading that page.
import { isBlockedEngineBundle } from '../shared/engine-bundles.js'
import { language } from './i18n.js'

function isHiddenEngineBundle(plugin, { ownWindow = false } = {}) {
  if (plugin.slot) return false
  if (plugin.sourceId === 'installed' && !plugin.installed && !plugin.error && !plugin.enabled) return true
  const pkg = String(plugin.packageName ?? (String(plugin.id ?? '').startsWith('dsh:') ? String(plugin.id).slice(4) : '')).trim()
  if (!pkg) return false
  return isBlockedEngineBundle(pkg, { desktop: ownWindow, enabled: Boolean(plugin.enabled || plugin.active || plugin.error) })
}

export function pluginText(plugin, field) {
  const lang = String(language?.() ?? 'en').toLowerCase()
  const locales = plugin.locales
  if (locales && typeof locales === 'object') {
    const exact = locales[lang]?.[field]
    if (exact) return exact
    const base = lang.split('-')[0]
    const primary = locales[base]?.[field]
    if (primary) return primary
  }
  return plugin[field] ?? ''
}

/** The catalog without the engine's own bundles and the read-only stand-in. */
export const shownPlugins = (view, { ownWindow = false } = {}) => (view?.plugins ?? []).filter(plugin => !isHiddenEngineBundle(plugin, { ownWindow }))
