// On-demand shortcut groups and DSH plugin shortcut defaults (used by Settings / Shortcuts dialog / plugin host).
export const SHORTCUT_GROUPS = [
  { id: 'navigation', label: 'Navigation' },
  { id: 'panels', label: 'Panels' },
  { id: 'conversation', label: 'Conversation' },
  { id: 'application', label: 'Application' },
  { id: 'chats', label: 'Quick switch' },
]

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
  if (!code || code === 'MouseBack' || code === 'MouseForward') return {}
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
