import { createElement as h } from 'react'
import { SelectMenu } from './ui/controls.js'
import { defaultWorkStyleOf, normalizeWorkStyle, workStyleLabel } from '../shared/work-style.js'
import { t } from './i18n.js'

// Per-Bot work style selector: follows the team default or sets an explicit style
// (`confirm` = Align first, `action` = Act first).
export function WorkStyleSelect({ value, prefs, disabled = false, wide = false, onPick }) {
  const teamDefault = defaultWorkStyleOf(prefs)
  const current = normalizeWorkStyle(value) ?? ''
  const options = [
    { value: '', label: t('Default ({style})', { style: t(workStyleLabel(teamDefault)) }) },
    { value: 'confirm', label: t('Align first') },
    { value: 'action', label: t('Act first') },
  ]
  return h(SelectMenu, {
    value: current,
    options,
    label: t('Work style'),
    disabled,
    className: wide ? 'bt-sel-wide' : undefined,
    onChange: (next) => {
      const picked = next === '' ? null : next
      const currentValue = current === '' ? null : current
      if (picked !== currentValue) onPick(picked)
    },
  })
}
