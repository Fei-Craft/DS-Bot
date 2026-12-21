// Reusable per-Bot 3-tier autonomy selector (`Default ({level})` | 3 built-in tiers).
// Composes canonical SelectMenu from `ui/controls.js`; zero redundant prose.
import { createElement as h } from 'react'
import { AUTONOMY_CHOICES, autonomyLabel, defaultAutonomyOf, normalizeAutonomy } from '../shared/autonomy.js'
import { SelectMenu } from './ui/controls.js'
import { t } from './i18n.js'

export function AutonomySelect({
  value,
  prefs,
  disabled = false,
  wide = false,
  onPick,
}) {
  const inherited = defaultAutonomyOf(prefs)
  const current = normalizeAutonomy(value) ?? ''
  const options = [
    { value: '', label: t('Default ({level})', { level: t(autonomyLabel(inherited)) }) },
    ...AUTONOMY_CHOICES.map(([id, label]) => ({ value: id, label: t(label) })),
  ]
  return h(SelectMenu, {
    label: t('Autonomy'),
    value: current,
    options,
    disabled,
    className: wide ? 'bt-sel-wide' : undefined,
    onChange: (next) => {
      const picked = next === '' ? null : next
      const prev = current === '' ? null : current
      if (picked !== prev) onPick(picked)
    },
  })
}
