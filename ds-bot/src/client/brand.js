// Runtime brand helper: distinguishes DS Bot standalone desktop mode (`window.dsBotApp`)
// from DSH plugin mode (`window.dshDesktop` / DSH Web) so standalone desktop users see
// "DS Bot" and "Classic Agent" instead of internal "DeepSeek Harness" or "DSH" jargon.
import { t } from './i18n.js'

const STANDALONE_BUILD = typeof __DS_BOT_STANDALONE__ === 'boolean' && __DS_BOT_STANDALONE__
const defaultScope = () => (typeof window === 'undefined' ? globalThis : window)

/**
 * Returns true when running inside the standalone DS Bot desktop app (`window.dsBotApp`).
 * Explicit `scope` overrides apply only when `__DS_BOT_STANDALONE__` is unset/false;
 * standalone Vite builds short-circuit on `STANDALONE_BUILD` to stay consistent with
 * `agentDisplayName` and `brand-copy.js`.
 */
export function isStandaloneDesktop(scope) {
  if (STANDALONE_BUILD) return true
  if (scope !== undefined) {
    if (!scope || typeof scope !== 'object') return false
    return Boolean(scope.dsBotApp)
  }
  const win = defaultScope()
  return Boolean(win?.dsBotApp ?? globalThis.dsBotApp)
}

/**
 * Returns the localized display name for the Classic/DSH Agent.
 * Explicit `scope` overrides apply only when `__DS_BOT_STANDALONE__` is unset/false;
 * standalone Vite builds short-circuit on `STANDALONE_BUILD` for dead-code elimination.
 */
export function agentDisplayName(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? t('Classic Agent') : 'DSH Agent'
}
