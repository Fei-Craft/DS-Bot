// Runtime brand helper: distinguishes DS Bot standalone desktop mode (`window.dsBotApp`)
// from DSH plugin mode (`window.dshDesktop` / DSH Web) so standalone desktop users see
// "DS Bot" and "Classic Agent" instead of internal "DeepSeek Harness" or "DSH" jargon.
import { t } from './i18n.js'

const STANDALONE_BUILD = typeof __DS_BOT_STANDALONE__ === 'boolean'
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

/**
 * Returns true when running inside the DSH Desktop host (`window.dshDesktop`) without `dsBotApp`.
 */
export function isDshPluginDesktop(scope) {
  if (scope !== undefined) {
    if (!scope || typeof scope !== 'object') return false
    return !scope.dsBotApp && Boolean(scope.dshDesktop)
  }
  if (STANDALONE_BUILD) return false
  const win = defaultScope()
  return !isStandaloneDesktop() && Boolean(win?.dshDesktop ?? globalThis.dshDesktop)
}

export function hostName(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? 'DS Bot' : 'DeepSeek Harness'
}

export function shortHostName(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? 'DS Bot' : 'DSH'
}

export function agentDisplayName(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? t('Classic Agent') : 'DSH Agent'
}

export function addAgentLabel(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? t('Add Classic Agent') : t('Add DSH Agent')
}

export function removeAgentLabel(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? t('Remove Classic Agent') : t('Remove DSH Agent')
}

export function plainAgentSessionSubtitle(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? t('Plain chat session') : t('Plain dsh session')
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
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? t('Updating DS Bot…') : t('Updating DSH…')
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
