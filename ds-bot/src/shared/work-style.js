// Per-Bot work style: controls whether a Bot aligns on an approach before making
// locally reversible edits (`confirm`, default) or biases toward executing and
// presenting verifiable local results (`action`). External/irreversible actions
// remain gated by approvals and permissions in both modes.

export const WORK_STYLES = Object.freeze(['confirm', 'action'])
export const DEFAULT_WORK_STYLE = 'confirm'

export const WORK_STYLE_LABELS = Object.freeze({
  confirm: 'Align first',
  action: 'Act first',
})

export const WORK_STYLE_CHOICES = Object.freeze([
  Object.freeze(['confirm', WORK_STYLE_LABELS.confirm]),
  Object.freeze(['action', WORK_STYLE_LABELS.action]),
])

export function isWorkStyle(value) {
  return value === 'confirm' || value === 'action'
}

// Team-level default work style (`prefs.defaultWorkStyle`), falling back to `confirm`.
export function defaultWorkStyleOf(prefs) {
  return isWorkStyle(prefs?.defaultWorkStyle) ? prefs.defaultWorkStyle : DEFAULT_WORK_STYLE
}

// Effective work style for a Bot: explicit Bot override, else team default, else `confirm`.
export function effectiveWorkStyle(bot, prefs) {
  if (isWorkStyle(bot?.workStyle)) return bot.workStyle
  return defaultWorkStyleOf(prefs)
}

export function workStyleLabel(style) {
  return WORK_STYLE_LABELS[isWorkStyle(style) ? style : DEFAULT_WORK_STYLE]
}

// Normalizes stored or incoming work style values.
// Returns `'confirm' | 'action' | null` (null = inherit/reset), or `undefined` when invalid.
export function normalizeWorkStyle(value, { allowDefault = true } = {}) {
  if (value === null) return allowDefault ? null : undefined
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().toLowerCase()
  if (trimmed === '' || trimmed === 'default') return allowDefault ? null : undefined
  return isWorkStyle(trimmed) ? trimmed : undefined
}
