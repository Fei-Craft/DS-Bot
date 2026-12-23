// Shared host theme/appearance state for desktop slot hooks (`slots.js`) and the lazy
// third-party DSH client bridge (`dsh-client-bridge.js`). Keeping the bus and snapshot
// derivation here avoids duplicating token math while keeping the eager footprint small.
import { fontStack, readAppearance } from '../../../ds-bot/src/shared/appearance.js'
import { accentIn, DANGER_DARK, derivePaletteTokens } from '../../../ds-bot/src/shared/theme-palette.js'

const HEX = /^#[0-9a-f]{6}$/i
const DANGER_LIGHT = '#e02135'
const SUCCESS_COLOR = '#16a34a'

export const BUILTIN_THEME_DEFS = Object.freeze([
  Object.freeze({ id: 'light', colorScheme: 'light', tokens: Object.freeze({}) }),
  Object.freeze({ id: 'dark', colorScheme: 'dark', tokens: Object.freeze({}) }),
])
export const DEFAULT_FONT_SIZES = Object.freeze({ text: 14, code: 11, terminal: 13 })
export const DEFAULT_FONT_FAMILIES = Object.freeze({ text: '', code: '', terminal: '' })

let currentState = null
const listeners = new Set()

const notify = () => {
  for (const listener of Array.from(listeners)) {
    if (!listeners.has(listener)) continue
    try { listener() } catch { /* ignore */ }
  }
}

export function publishDesktopTheme(next) {
  currentState = next && typeof next === 'object' ? next : null
  notify()
}

export function resetDesktopTheme() {
  if (currentState === null) return
  currentState = null
  notify()
}

export function getDesktopTheme() {
  return currentState
}

export function subscribeDesktopTheme(listener) {
  if (typeof listener !== 'function') return () => {}
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const clampInt = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function deriveFontSizes(appearance) {
  const text = clampInt(appearance.fontSize, 10, 22, 14)
  if (text === 14) return DEFAULT_FONT_SIZES
  return Object.freeze({
    text,
    code: clampInt((11 * text) / 14, 10, 16, 11),
    terminal: clampInt((13 * text) / 14, 10, 20, 13),
  })
}

function deriveFontFamilies(appearance) {
  const text = appearance.uiFont ? fontStack(appearance.uiFont) : ''
  const code = appearance.codeFont ? fontStack(appearance.codeFont) : ''
  if (!text && !code) return DEFAULT_FONT_FAMILIES
  return Object.freeze({ text, code, terminal: code })
}

function deriveDshTokens(modeColors, dark, accent) {
  const p = derivePaletteTokens(modeColors, dark, accent)
  return Object.freeze({
    '--dsw-alias-bg-base': p.main,
    '--dsw-alias-bg-layer-1': p.sidebar,
    '--dsw-alias-bg-layer-2': p.card,
    '--dsw-alias-bg-layer-3': p.hover,
    '--dsw-alias-bg-layer-4': p.active,
    '--dsw-alias-bg-overlay': p.card,
    '--dsw-alias-border-l1': p.line,
    '--dsw-alias-border-l2': p.line2,
    '--dsw-alias-brand-primary': p.accent,
    '--dsw-alias-link': p.accent,
    '--dsw-alias-label-primary': p.ink,
    '--dsw-alias-label-secondary': p.ink2,
    '--dsw-alias-label-tertiary': p.ink3,
    '--dsw-alias-state-business-primary': p.accent,
    '--dsw-alias-state-error-primary': dark ? DANGER_DARK : DANGER_LIGHT,
    '--dsw-alias-state-idle-primary': p.ink3,
    '--dsw-alias-state-success-primary': SUCCESS_COLOR,
    '--dsw-alias-state-warn-primary': p.warn,
    '--dsw-specific-sidebar-fill': p.sidebar,
    '--dsw-specific-input-major': p.card,
  })
}

const isValidColors = mode => Boolean(
  mode && typeof mode === 'object' && HEX.test(mode.bg) && HEX.test(mode.sidebar)
  && HEX.test(mode.bubble) && HEX.test(mode.card) && HEX.test(mode.text)
  && HEX.test(mode.user) && HEX.test(mode.userText) && HEX.test(mode.accent),
)

export function readDomMode(doc) {
  return doc?.body?.hasAttribute?.('data-ds-dark-theme') ? 'dark' : 'light'
}

export function readDomPreference(doc, currentMode) {
  const raw = doc?.documentElement?.dataset?.dsThemeSource
    ?? doc?.documentElement?.getAttribute?.('data-ds-theme-source')
  return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : currentMode
}

export function observeThemeDocument(doc, callback) {
  if (typeof globalThis.MutationObserver !== 'function' || (!doc?.body && !doc?.documentElement)) return null
  const observer = new globalThis.MutationObserver(callback)
  if (doc?.body && doc.body === doc.documentElement) {
    observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'data-ds-theme-source'] })
  } else {
    if (doc?.body) observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    if (doc?.documentElement) observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-ds-theme-source'] })
  }
  return observer
}

export function buildThemeSnapshotState(currentMode, preference, hostState) {
  if (!hostState || typeof hostState !== 'object') {
    return {
      preference,
      fontSizes: DEFAULT_FONT_SIZES,
      fontFamilies: DEFAULT_FONT_FAMILIES,
      active: BUILTIN_THEME_DEFS[currentMode === 'dark' ? 1 : 0],
      themes: BUILTIN_THEME_DEFS,
    }
  }
  const dark = currentMode === 'dark'
  const appearance = readAppearance(hostState.appearance)
  // Preserve case so `darkAccent()` matches uppercase preset hexes in `INKS`.
  const accent = typeof hostState.accent === 'string' && HEX.test(hostState.accent)
    ? hostState.accent
    : undefined
  const rawThemes = hostState.themes && typeof hostState.themes === 'object' ? hostState.themes : null
  const list = []
  let active = null
  const wantedId = typeof hostState.themeId === 'string' && hostState.themeId ? hostState.themeId : undefined
  if (rawThemes) {
    for (const [id, def] of Object.entries(rawThemes)) {
      if (id === 'system' || !isValidColors(def?.[currentMode])) continue
      const entry = Object.freeze({
        id,
        colorScheme: currentMode,
        tokens: deriveDshTokens(def[currentMode], dark, accentIn(def, currentMode, accent)),
      })
      list.push(entry)
      if (id === wantedId) active = entry
    }
  }
  if (!active && isValidColors(hostState.theme?.[currentMode])) {
    const id = wantedId && wantedId !== 'system' ? wantedId : 'deepseek'
    active = Object.freeze({
      id,
      colorScheme: currentMode,
      tokens: deriveDshTokens(hostState.theme[currentMode], dark, accentIn(hostState.theme, currentMode, accent)),
    })
    if (!list.some(item => item.id === id)) list.push(active)
  }
  if (!active) active = list[0] ?? BUILTIN_THEME_DEFS[dark ? 1 : 0]
  return {
    preference,
    fontSizes: deriveFontSizes(appearance),
    fontFamilies: deriveFontFamilies(appearance),
    active,
    themes: list.length > 0 ? Object.freeze(list) : BUILTIN_THEME_DEFS,
  }
}

const shallowEqual = (a, b) => {
  if (a === b) return true
  if (!a || !b) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (!Object.hasOwn(b, k) || !Object.is(a[k], b[k])) return false
  }
  return true
}

const themeDefEqual = (a, b) => (
  a === b || (Boolean(a && b) && a.id === b.id && a.colorScheme === b.colorScheme && shallowEqual(a.tokens, b.tokens))
)

const themesEqual = (a, b) => {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!themeDefEqual(a[i], b[i])) return false
  }
  return true
}

export function themeSnapshotEqual(a, b) {
  return Boolean(a && b)
    && a.preference === b.preference
    && shallowEqual(a.fontSizes, b.fontSizes)
    && shallowEqual(a.fontFamilies, b.fontFamilies)
    && themeDefEqual(a.active, b.active)
    && themesEqual(a.themes, b.themes)
}
