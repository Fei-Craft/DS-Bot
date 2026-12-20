// Brand-adapted copy for lazy setup, model, preset, and About surfaces.
// Kept separate from `brand.js` so eager desktop startup chunks do not hoist
// lazy setup/preset/model strings into `index.js`.
import { isStandaloneDesktop } from './brand.js'
import { t } from './i18n.js'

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

export function engineRowLabel(scope) {
  return isStandaloneDesktop(scope) ? t('Runtime engine') : 'DeepSeek Harness'
}
