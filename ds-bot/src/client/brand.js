// Runtime brand helper: distinguishes DS Bot standalone desktop mode (`window.dsBotApp`)
// from DSH plugin mode (`window.dshDesktop` / DSH Web) so standalone desktop users see
// "DS Bot" and "Classic Agent" instead of internal "DeepSeek Harness" or "DSH" jargon.
import { t } from './i18n.js'

const STANDALONE_BUILD = typeof __DS_BOT_STANDALONE__ === 'boolean' && __DS_BOT_STANDALONE__
const defaultScope = () => (typeof window === 'undefined' ? globalThis : window)

/**
 * Returns true when running inside the standalone DS Bot desktop app (`window.dsBotApp`).
 * When an explicit `scope` is passed (for tests), reads only from that scope.
 */
export function isStandaloneDesktop(scope) {
  if (scope !== undefined) {
    if (!scope || typeof scope !== 'object') return false
    return Boolean(scope.dsBotApp)
  }
  if (STANDALONE_BUILD) return true
  const win = defaultScope()
  return Boolean(win?.dsBotApp ?? globalThis.dsBotApp)
}

export function agentDisplayName(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? t('Classic Agent') : 'DSH Agent'
}

export function botUpdateInstalledLabel(version, scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope)
    ? t('DS Bot {version} is installed. Restart DS Bot to use it.', { version })
    : t('DS Bot {version} is installed. Restart DSH to use it.', { version })
}

export function botUpdateRestartText(version, scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope)
    ? t('Restart DS Bot to start using DS Bot {version}.', { version })
    : t('Restart DSH to start using DS Bot {version}.', { version })
}

export function engineUpdateDialogLabel(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? t('Engine update') : t('DSH update')
}

export function engineUpdatingLabel(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? t('Updating DS Bot engine…') : t('Updating DSH…')
}

export function engineInstalledRestartText(version, scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope)
    ? t('Restart DS Bot to start using version {version}.', { version })
    : t('Restart DSH to start using DSH {version}.', { version })
}

export function engineAvailableLabel(version, scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope)
    ? t('DS Bot engine {version} is available', { version })
    : t('DSH {version} is available', { version })
}

export function engineVersionHeading(version, scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope)
    ? t('DS Bot engine {version}', { version })
    : t('DSH {version}', { version })
}
