// Lightweight quota helpers shared by the sidebar's eager path.
// No React, no DOM and no quota-strip components here: the sidebar first-load only
// needs the tone, label and route-shape functions, not the Settings quota page.
import { t } from './i18n.js'

const SIDEBAR_QUOTA_ENGINES = new Set(['local-claude-code', 'local-codex-cli', 'local-antigravity', 'local-grok-cli'])
const QUOTA_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export function splitQuotaRoute(route) {
  if (typeof route !== 'string') return null
  const at = route.indexOf('@')
  if (at <= 0 || route.indexOf('@', at + 1) !== -1) return null
  const baseRoute = route.slice(0, at)
  const profileId = route.slice(at + 1)
  if (!QUOTA_PROFILE_ID_RE.test(profileId)) return null
  return { baseRoute, profileId }
}

// Synchronous route-shape knowledge only: Codex, Claude Code and Grok CLI support
// their global and @profile routes; Antigravity supports only the global route.
// Unknown routes never guess — they simply get no slot.
export function isSidebarQuotaRoute(route) {
  if (typeof route !== 'string' || !route.startsWith('local-')) return false
  const split = splitQuotaRoute(route)
  if (split !== null) return split.baseRoute !== 'local-antigravity' && SIDEBAR_QUOTA_ENGINES.has(split.baseRoute)
  return SIDEBAR_QUOTA_ENGINES.has(route)
}

export function windowLabel(entry) {
  if (typeof entry?.label === 'string' && entry.label !== '') {
    return entry.label === 'Monthly spend' ? t('Monthly spend') : entry.label
  }
  return entry?.window === '5h' ? t('5h')
    : entry?.window === 'weekly' ? t('Weekly')
      : entry?.window === 'monthly' ? t('Monthly')
        : entry?.window ?? ''
}

export function quotaTone(remainingFraction, disabled) {
  if (disabled || remainingFraction === null) return 'muted'
  if (remainingFraction === 0) return 'danger'
  if (remainingFraction <= 0.2) return 'warn'
  return 'ok'
}
