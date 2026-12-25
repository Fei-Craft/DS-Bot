// Quota display labels and tone names shared by the sidebar slot model and the
// lazy quota strip. Only loaded with quota UI, not on the first paint path.
import { t } from './i18n.js'

export function windowLabel(entry) {
  if (typeof entry?.label === 'string' && entry.label !== '') {
    return entry.label === 'Monthly spend' ? t('Monthly spend') : entry.label
  }
  return entry?.window === '5h' ? t('5h')
    : entry?.window === 'weekly' ? t('Weekly')
      : entry?.window === 'monthly' ? t('Monthly')
        : entry?.window ?? ''
}

export function quotaTone(remainingFraction, disabled) {
  if (disabled || remainingFraction === null) return 'muted'
  if (remainingFraction === 0) return 'danger'
  if (remainingFraction <= 0.2) return 'warn'
  return 'ok'
}
