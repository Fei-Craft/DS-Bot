// On-demand shortcut display & DSH plugin default helpers for Palette, Settings -> Shortcuts,
// ShortcutsDialog, and plugin registration. Re-exported from `shortcuts-model.js`.

export const SHORTCUT_GROUPS = [
  { id: 'navigation', label: 'Navigation' },
  { id: 'panels', label: 'Panels' },
  { id: 'conversation', label: 'Conversation' },
  { id: 'application', label: 'Application' },
  { id: 'chats', label: 'Quick switch' },
]

const MOUSE_CODES = new Set(['MouseBack', 'MouseForward'])

const CODE_LABELS = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Space: 'Space',
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Escape: 'Esc',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Home: 'Home',
  End: 'End',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  MouseBack: 'Mouse Back',
  MouseForward: 'Mouse Forward',
}

const isMac = () => {
  if (typeof navigator === 'undefined') return false
  const uaPlatform = navigator.userAgentData?.platform
  if (uaPlatform) {
    if (/mac|ios|iphone|ipad|ipod/i.test(uaPlatform)) return true
    if (/win|linux|android|cros/i.test(uaPlatform)) return false
  }
  return /mac|ios|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '')
}

const resolveMods = (binding, mac) => ({
  meta: Boolean(mac && binding.mod),
  ctrl: Boolean(binding.ctrl || (!mac && binding.mod)),
  alt: Boolean(binding.alt),
  shift: Boolean(binding.shift),
})

/**
 * Converts a normalized shortcut binding into DSH ShortcutRegistry modifier tokens.
 */
export function bindingToDshModifiers(binding) {
  if (!binding) return []
  const mods = []
  if (binding.mod) mods.push('primary')
  if (binding.ctrl) mods.push('control')
  if (binding.alt) mods.push('alt')
  if (binding.shift) mods.push('shift')
  return mods
}

/**
 * Builds DSH ShortcutRegistry per-profile defaults from a unified shortcut definition.
 * Desktop profiles derive from `def.defaultBinding` unless `def.plugin.desktopModifiers`
 * overrides them to avoid host shortcut collisions; `web:linux` is omitted to match DSH's
 * web-profile validation rules.
 */
export function pluginShortcutDefaults(def) {
  const code = def?.defaultBinding?.code
  if (!code || MOUSE_CODES.has(code)) return {}
  const desktopModifiers = def?.plugin?.desktopModifiers ?? bindingToDshModifiers(def.defaultBinding)
  const webModifiers = def?.plugin?.webModifiers
  return {
    'desktop:macos': { code, modifiers: desktopModifiers },
    'desktop:windows': { code, modifiers: desktopModifiers },
    'desktop:linux': { code, modifiers: desktopModifiers },
    ...(webModifiers ? {
      'web:macos': { code, modifiers: webModifiers },
      'web:windows': { code, modifiers: webModifiers },
    } : {}),
  }
}

export function codeLabel(code) {
  if (!code) return ''
  if (code.startsWith('Key') && code.length === 4) return code.slice(3)
  if (code.startsWith('Digit') && code.length === 6) return code.slice(5)
  if (code.startsWith('Numpad')) return `Num${code.slice(6)}`
  return CODE_LABELS[code] ?? code
}

/**
 * Formats a binding into individual keycap labels for visual rendering.
 */
export function formatBindingCaps(binding, mac = isMac()) {
  if (!binding || !binding.code) return []
  const mods = resolveMods(binding, mac)
  const caps = []
  if (mac) {
    if (mods.ctrl) caps.push('⌃')
    if (mods.alt) caps.push('⌥')
    if (mods.shift) caps.push('⇧')
    if (mods.meta) caps.push('⌘')
  } else {
    if (mods.ctrl) caps.push('Ctrl')
    if (mods.alt) caps.push('Alt')
    if (mods.shift) caps.push('Shift')
    if (mods.meta) caps.push('Meta')
  }
  caps.push(codeLabel(binding.code))
  return caps
}

/**
 * Formats a binding for the `aria-keyshortcuts` attribute.
 */
export function formatBindingAria(binding, mac = isMac()) {
  if (!binding || !binding.code || MOUSE_CODES.has(binding.code)) return undefined
  const mods = resolveMods(binding, mac)
  const parts = []
  if (mods.ctrl) parts.push('Control')
  if (mods.alt) parts.push('Alt')
  if (mods.shift) parts.push('Shift')
  if (mods.meta) parts.push('Meta')
  parts.push(codeLabel(binding.code))
  return parts.join('+')
}
