// The plugin's colors switch on body[data-ds-dark-theme], which DSH sets; here the team's
// appearance sets it: light, dark, or the system's mode when it names none.
// html[data-ds-theme-source] mirrors the choice so preload's reportLook updates Electron's
// nativeTheme for macOS vibrancy and Windows 11 Mica.
//
// This is the small eager baseline painter. The full appearance host (per-owner plugin
// overrides, listeners) lives in appearance-host.js and is installed here when the
// lazily imported dsh-client-bridge.js loads it.
let installHost = null
let hostOwns = null
let chosen
const dark = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null

const paint = () => {
  // Only a created appearance host owns the DOM: its own media listener repaints
  // from live mode/overrides. The factory is installed when the lazy bridge module
  // evaluates, before any host exists — until then this baseline must keep painting
  // (the bridge import may be abandoned before a host is ever created).
  if (installHost && (!hostOwns || hostOwns(document))) return
  document.body.toggleAttribute('data-ds-dark-theme', chosen === 'dark' || (chosen !== 'light' && dark?.matches))
  document.documentElement.dataset.dsThemeSource = chosen === 'light' || chosen === 'dark' ? chosen : 'system'
}
dark?.addEventListener?.('change', paint)

export function setAppearanceHost(factory, owns = null) { installHost = factory; hostOwns = owns }

export function appearanceHostFor(doc = null) {
  return installHost ? installHost(doc) : null
}

export const createAppearanceHost = appearanceHostFor

/** @param {'light' | 'dark' | undefined} mode - undefined follows the system */
export function paintMode(mode) {
  if (installHost) {
    installHost(typeof document === 'undefined' ? null : document).syncMode(mode)
    return
  }
  chosen = mode
  paint()
}
