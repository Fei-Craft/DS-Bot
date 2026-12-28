// Brand-adapted update/restart copy shared by the sidebar UpdateButton and About page.
// Kept separate from `brand-copy.js` so eager sidebar imports do not hoist lazy-only
// setup/menu/preset helpers into the desktop app's cold-start bundle.
import { isStandaloneDesktop } from './brand.js'
import { t } from './i18n.js'

const STANDALONE_BUILD = typeof __DS_BOT_STANDALONE__ === 'boolean' && __DS_BOT_STANDALONE__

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
