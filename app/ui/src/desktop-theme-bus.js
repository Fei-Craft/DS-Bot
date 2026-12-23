// Ultra-light shared host theme/appearance bus for eager desktop code (`app.js`,
// `slots.js`) and the lazy DSH client bridge (`dsh-client-bridge.js`). Zero imports
// from `ds-bot/src/*` keep the eager bundle small and preserve narrow test stubs;
// `dsh-client-bridge.js` registers the full `--dsw-*` token projector when loaded.
const EMPTY_TOKENS = Object.freeze({})

export const BUILTIN_THEME_DEFS = Object.freeze([
  Object.freeze({ id: 'light', colorScheme: 'light', tokens: EMPTY_TOKENS }),
  Object.freeze({ id: 'dark', colorScheme: 'dark', tokens: EMPTY_TOKENS }),
])
export const DEFAULT_FONT_SIZES = Object.freeze({ text: 14, code: 11, terminal: 13 })
export const DEFAULT_FONT_FAMILIES = Object.freeze({ text: '', code: '', terminal: '' })

let currentState = null
let projector = null
let projectorVersion = 0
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

export function registerDesktopThemeProjector(fn) {
  projector = typeof fn === 'function' ? fn : null
  projectorVersion += 1
  notify()
}

export function getDesktopThemeProjectorVersion() {
  return projectorVersion
}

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

function buildFallbackSnapshotState(currentMode, preference, hostState) {
  const fallback = BUILTIN_THEME_DEFS[currentMode === 'dark' ? 1 : 0]
  if (!hostState || typeof hostState !== 'object') {
    return {
      preference,
      fontSizes: DEFAULT_FONT_SIZES,
      fontFamilies: DEFAULT_FONT_FAMILIES,
      active: fallback,
      themes: BUILTIN_THEME_DEFS,
    }
  }
  const appearance = hostState.appearance && typeof hostState.appearance === 'object' ? hostState.appearance : {}
  const textPx = Number.isInteger(appearance.fontSize) && appearance.fontSize >= 12 && appearance.fontSize <= 20
    ? appearance.fontSize
    : 14
  const fontSizes = textPx === 14
    ? DEFAULT_FONT_SIZES
    : Object.freeze({
        text: textPx,
        code: Math.max(10, Math.min(16, Math.round((11 * textPx) / 14))),
        terminal: Math.max(10, Math.min(20, Math.round((13 * textPx) / 14))),
      })
  const uiFont = typeof appearance.uiFont === 'string' ? appearance.uiFont.trim() : ''
  const codeFont = typeof appearance.codeFont === 'string' ? appearance.codeFont.trim() : ''
  const fontFamilies = (!uiFont && !codeFont)
    ? DEFAULT_FONT_FAMILIES
    : Object.freeze({ text: uiFont, code: codeFont, terminal: codeFont })
  const rawThemes = hostState.themes && typeof hostState.themes === 'object' ? hostState.themes : null
  const wantedId = typeof hostState.themeId === 'string' && hostState.themeId && hostState.themeId !== 'system'
    ? hostState.themeId
    : undefined
  const list = []
  let active = null
  if (rawThemes) {
    for (const id of Object.keys(rawThemes)) {
      if (id === 'system') continue
      const entry = Object.freeze({ id, colorScheme: currentMode, tokens: EMPTY_TOKENS })
      list.push(entry)
      if (id === wantedId) active = entry
    }
  }
  if (!active && wantedId) {
    active = Object.freeze({ id: wantedId, colorScheme: currentMode, tokens: EMPTY_TOKENS })
    list.push(active)
  }
  return {
    preference,
    fontSizes,
    fontFamilies,
    active: active ?? list[0] ?? fallback,
    themes: list.length > 0 ? Object.freeze(list) : BUILTIN_THEME_DEFS,
  }
}

export function buildDesktopThemeSnapshot(currentMode, preference, hostState) {
  return projector
    ? projector(currentMode, preference, hostState)
    : buildFallbackSnapshotState(currentMode, preference, hostState)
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

export function desktopThemeSnapshotEqual(a, b) {
  return Boolean(a && b)
    && a.preference === b.preference
    && shallowEqual(a.fontSizes, b.fontSizes)
    && shallowEqual(a.fontFamilies, b.fontFamilies)
    && themeDefEqual(a.active, b.active)
    && themesEqual(a.themes, b.themes)
}
