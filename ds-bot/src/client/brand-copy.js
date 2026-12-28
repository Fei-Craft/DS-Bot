// Brand-adapted copy for lazy setup, menu, palette, model, preset, and About surfaces.
// Kept separate from `brand.js` so eager desktop startup chunks do not hoist
// lazy strings into `index.js`.
// Note: explicit `scope` overrides apply only when `__DS_BOT_STANDALONE__` is unset/false;
// standalone Vite builds short-circuit on `STANDALONE_BUILD` so plugin-only copy is tree-shaken.
import { isStandaloneDesktop } from './brand.js'
import { t } from './i18n.js'

const STANDALONE_BUILD = typeof __DS_BOT_STANDALONE__ === 'boolean' && __DS_BOT_STANDALONE__
const defaultScope = () => (typeof window === 'undefined' ? globalThis : window)

/**
 * Returns true when running inside the DSH Desktop host (`window.dshDesktop`) without `dsBotApp`.
 */
export function isDshPluginDesktop(scope) {
  if (STANDALONE_BUILD) return false
  if (scope !== undefined) {
    if (!scope || typeof scope !== 'object') return false
    return !scope.dsBotApp && Boolean(scope.dshDesktop)
  }
  const win = defaultScope()
  return !isStandaloneDesktop() && Boolean(win?.dshDesktop ?? globalThis.dshDesktop)
}

export function hostName(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? 'DS Bot' : 'DeepSeek Harness'
}

export function shortHostName(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? 'DS Bot' : 'DSH'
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

export function emptyModelsHint(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope)
    ? t('Add a provider and a model in Settings first, or pick one in the Bot\'s chat later.')
    : t('Add a provider and a model in DeepSeek Harness first, or pick one in the Bot\'s chat later.')
}

export function noModelsSetUpHint(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope)
    ? t('No models are set up in DS Bot yet.')
    : t('No models are set up in DeepSeek Harness yet.')
}

export function defaultPresetName(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? t('DS Bot default') : t('DSH default')
}

export function defaultPresetDescription(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope)
    ? t('The default for new tasks in DS Bot.')
    : t('The default for new tasks in DeepSeek Harness.')
}

export function presetFallbackDescription(reason, scope) {
  if (STANDALONE_BUILD || isStandaloneDesktop(scope)) {
    return reason
      ? t('Standard is unavailable ({reason}); DS Bot will choose the preset.', { reason })
      : t('Standard is unavailable; DS Bot will choose the preset.')
  }
  return reason
    ? t('Standard is unavailable ({reason}); DeepSeek Harness will choose the preset.', { reason })
    : t('Standard is unavailable; DeepSeek Harness will choose the preset.')
}

export function engineRowLabel(scope) {
  return STANDALONE_BUILD || isStandaloneDesktop(scope) ? t('Runtime engine') : 'DeepSeek Harness'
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
