// Runtime brand helper: distinguishes DS Bot standalone desktop mode (`window.dsBotApp`)
// from DSH plugin mode (`window.dshDesktop` / DSH Web) so standalone desktop users see
// "DS Bot" and "Classic Agent" instead of internal "DeepSeek Harness" or "DSH" jargon.
import { t } from './i18n.js'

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
  const win = defaultScope()
  return !isStandaloneDesktop() && Boolean(win?.dshDesktop ?? globalThis.dshDesktop)
}

export function hostName(scope) {
  return isStandaloneDesktop(scope) ? 'DS Bot' : 'DeepSeek Harness'
}

export function shortHostName(scope) {
  return isStandaloneDesktop(scope) ? 'DS Bot' : 'DSH'
}

export function agentDisplayName(scope) {
  return isStandaloneDesktop(scope) ? t('Classic Agent') : 'DSH Agent'
}

export function addAgentLabel(scope) {
  return isStandaloneDesktop(scope) ? t('Add Classic Agent') : t('Add DSH Agent')
}

export function removeAgentLabel(scope) {
  return isStandaloneDesktop(scope) ? t('Remove Classic Agent') : t('Remove DSH Agent')
}

export function plainAgentSessionSubtitle(scope) {
  return isStandaloneDesktop(scope) ? t('Plain chat session') : t('Plain dsh session')
}

export function emptyModelsHint(scope) {
  return isStandaloneDesktop(scope)
    ? t('Add a provider and a model in Settings first, or pick one in the Bot\'s chat later.')
    : t('Add a provider and a model in DeepSeek Harness first, or pick one in the Bot\'s chat later.')
}

export function noModelsSetUpHint(scope) {
  return isStandaloneDesktop(scope)
    ? t('No models are set up in DS Bot yet.')
    : t('No models are set up in DeepSeek Harness yet.')
}

export function defaultPresetName(scope) {
  return isStandaloneDesktop(scope) ? t('DS Bot default') : t('DSH default')
}

export function defaultPresetDescription(scope) {
  return isStandaloneDesktop(scope)
    ? t('The default for new tasks in DS Bot.')
    : t('The default for new tasks in DeepSeek Harness.')
}

export function presetFallbackDescription(reason, scope) {
  if (isStandaloneDesktop(scope)) {
    return reason
      ? t('Standard is unavailable ({reason}); DS Bot will choose the preset.', { reason })
      : t('Standard is unavailable; DS Bot will choose the preset.')
  }
  return reason
    ? t('Standard is unavailable ({reason}); DeepSeek Harness will choose the preset.', { reason })
    : t('Standard is unavailable; DeepSeek Harness will choose the preset.')
}

export function botUpdateInstalledLabel(version, scope) {
  return isStandaloneDesktop(scope)
    ? t('DS Bot {version} is installed. Restart DS Bot to use it.', { version })
    : t('DS Bot {version} is installed. Restart DSH to use it.', { version })
}

export function botUpdateRestartText(version, scope) {
  return isStandaloneDesktop(scope)
    ? t('Restart DS Bot to start using DS Bot {version}.', { version })
    : t('Restart DSH to start using DS Bot {version}.', { version })
}

export function engineRowLabel(scope) {
  return isStandaloneDesktop(scope) ? t('Runtime engine') : 'DeepSeek Harness'
}

export function engineUpdateDialogLabel(scope) {
  return isStandaloneDesktop(scope) ? t('Engine update') : t('DSH update')
}

export function engineUpdatingLabel(scope) {
  return isStandaloneDesktop(scope) ? t('Updating DS Bot…') : t('Updating DSH…')
}

export function engineInstalledRestartText(version, scope) {
  return isStandaloneDesktop(scope)
    ? t('Restart DS Bot to start using version {version}.', { version })
    : t('Restart DSH to start using DSH {version}.', { version })
}

export function engineAvailableLabel(version, scope) {
  return isStandaloneDesktop(scope)
    ? t('DS Bot engine {version} is available', { version })
    : t('DSH {version} is available', { version })
}

export function engineVersionHeading(version, scope) {
  return isStandaloneDesktop(scope)
    ? t('DS Bot engine {version}', { version })
    : t('DSH {version}', { version })
}

export function runtimeBrand(scope) {
  const standalone = isStandaloneDesktop(scope)
  return {
    standalone,
    hostName: hostName(scope),
    shortHostName: shortHostName(scope),
    agentName: agentDisplayName(scope),
    addAgentLabel: addAgentLabel(scope),
    removeAgentLabel: removeAgentLabel(scope),
    plainAgentSessionSubtitle: plainAgentSessionSubtitle(scope),
    emptyModelsHint: emptyModelsHint(scope),
    noModelsSetUpHint: noModelsSetUpHint(scope),
    defaultPresetName: defaultPresetName(scope),
    defaultPresetDescription: defaultPresetDescription(scope),
    engineRowLabel: engineRowLabel(scope),
    engineUpdateDialogLabel: engineUpdateDialogLabel(scope),
    engineUpdatingLabel: engineUpdatingLabel(scope),
  }
}
