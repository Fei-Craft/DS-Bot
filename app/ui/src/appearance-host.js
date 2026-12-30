// The plugin's colors switch on body[data-ds-dark-theme], which DSH sets; here the team's
// appearance sets it: light, dark, or the system's mode when it names none.
// html[data-ds-theme-source] mirrors the choice so preload's reportLook updates Electron's
// nativeTheme for macOS vibrancy and Windows 11 Mica. It stays the user's own choice even
// while a plugin override is active: Electron's nativeTheme must not follow a temporary
// plugin theme into the next cold start.
//
// A third-party UI plugin borrows the document for a while through a temporary,
// per-owner override (setOverride / clearOverride); the baseline itself only moves
// when the user's appearance setting changes (setMode), and that change clears every
// plugin override.
//
// This module is loaded with the lazily imported dsh-client-bridge.js. It installs
// its factory into mode.js (the small eager baseline painter) at module evaluation,
// so mode.js can keep painting without bundling the whole host at first load.
import { setAppearanceHost } from './mode.js'

const hosts = new WeakMap()

const asScheme = (value) => (value === 'light' || value === 'dark' ? value : undefined)

export function createAppearanceHost(doc = typeof document !== 'undefined' ? document : null) {
  const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null
  let systemDark = media ? Boolean(media.matches) : Boolean(doc?.body?.hasAttribute?.('data-ds-dark-theme'))
  let mode = asScheme(doc?.documentElement?.dataset?.dsThemeSource)
  const overrides = new Map()
  const listeners = new Set()

  const baseline = () => (mode === 'light' || mode === 'dark' ? mode : systemDark ? 'dark' : 'light')
  const effective = () => {
    let value = baseline()
    for (const scheme of overrides.values()) value = scheme
    return value
  }

  const notify = (type) => {
    const event = { type, mode: mode ?? 'system', baseline: baseline(), effective: effective() }
    for (const listener of Array.from(listeners)) {
      try { listener(event) } catch { /* one listener must not break the rest */ }
    }
  }

  const paint = () => {
    try { doc?.body?.toggleAttribute?.('data-ds-dark-theme', effective() === 'dark') } catch { /* fake doc */ }
    try {
      // This attribute mirrors the user's own mode only. A plugin override must not
      // leak into Electron's nativeTheme (preload watches it) or feed back into
      // matchMedia's result; the plugin scheme is carried by body[data-ds-dark-theme].
      const desired = mode === 'light' || mode === 'dark' ? mode : 'system'
      if (doc?.documentElement?.dataset) doc.documentElement.dataset.dsThemeSource = desired
      else if (typeof doc?.documentElement?.setAttribute === 'function') doc.documentElement.setAttribute('data-ds-theme-source', desired)
    } catch { /* dataset can be read-only on a test doc */ }
  }

  if (media?.addEventListener) {
    media.addEventListener('change', (event) => {
      systemDark = event && event.matches !== undefined ? Boolean(event.matches) : Boolean(media.matches)
      paint()
      notify('system')
    })
  }

  paint()

  return {
    getMode: () => mode ?? 'system',
    getBaseline: baseline,
    getEffective: effective,
    hasOverrides: () => overrides.size > 0,
    // A mount-time sync of the user's current mode must not clear a plugin override
    // when the mode is already the same (e.g. an App remount after an error). Only a
    // real mode change is an explicit appearance choice that clears overrides.
    syncMode(next) {
      const wanted = asScheme(next)
      if (wanted === mode) return false
      const hadOverrides = overrides.size > 0
      mode = wanted
      overrides.clear()
      paint()
      notify('mode')
      return hadOverrides
    },
    setMode(next) {
      const wanted = asScheme(next)
      if (wanted === mode && overrides.size === 0) return false
      const hadOverrides = overrides.size > 0
      mode = wanted
      overrides.clear()
      paint()
      notify('mode')
      return hadOverrides
    },
    setOverride(owner, scheme) {
      const wanted = asScheme(scheme)
      if (!wanted) return false
      if (overrides.get(owner) === wanted) return false
      overrides.delete(owner)
      overrides.set(owner, wanted)
      paint()
      notify('override')
      return true
    },
    clearOverride(owner) {
      if (!overrides.has(owner)) return false
      overrides.delete(owner)
      paint()
      notify('override')
      return true
    },
    clearOverrides() {
      if (overrides.size === 0) return false
      overrides.clear()
      paint()
      notify('override')
      return true
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    paint,
  }
}

// Whether a host has actually been created for this document (and so attached its
// own media listener): mode.js keeps its baseline painter until this turns true.
export function hasAppearanceHost(doc = null) {
  return Boolean(doc && hosts.has(doc))
}

export function appearanceHostFor(doc = null) {
  if (!doc) return createAppearanceHost(null)
  let host = hosts.get(doc)
  if (!host) {
    host = createAppearanceHost(doc)
    hosts.set(doc, host)
  }
  return host
}

setAppearanceHost(appearanceHostFor, hasAppearanceHost)
