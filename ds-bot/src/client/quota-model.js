// Route-shape knowledge shared by the sidebar's eager path.
const QUOTA_ENGINES = ['local-claude-code', 'local-codex-cli', 'local-grok-cli']
const QUOTA_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

// Codex, Claude Code and Grok CLI support their global and @profile routes;
// Antigravity supports only its global route. Unknown routes get no slot.
export function isSidebarQuotaRoute(route) {
  if (typeof route !== 'string') return false
  const at = route.indexOf('@')
  if (at < 0) return route === 'local-antigravity' || QUOTA_ENGINES.includes(route)
  return QUOTA_ENGINES.includes(route.slice(0, at)) && QUOTA_PROFILE_ID_RE.test(route.slice(at + 1)) && route.indexOf('@', at + 1) < 0
}
