// Anchored breakdown popover for HeaderSpendPill.
// Kept separate from header.js so the desktop cold-start bundle does not eagerly
// pull provider-logo-data.js (~92 KiB) and usage-data.js/usage-pricing.js (~24 KiB).
import { createElement as h } from 'react'
import { Dialog } from './ui/dialog.js'
import { ProviderLogo, matchProviderId } from './provider-logos.js'
import { DEFAULT_PRICING_UPDATED_AT, compact, formatUsd } from './usage-data.js'
import { t } from './i18n.js'

export function HeaderSpendPopover({ data, allUnpriced, budget, budgetTone, callsLabel, actions, onClose }) {
  const budgetUsedText = budget?.unit === 'tokens' ? compact(budget.used ?? 0) : formatUsd(budget?.used ?? 0)
  const budgetLimitText = budget?.unit === 'tokens' ? compact(budget.limit ?? 0) : formatUsd(budget?.limit ?? 0)
  const models = data.models ?? []
  const hasCustom = models.some(entry => entry.source === 'custom')
  const updatedDates = models.map(entry => entry.updatedAt).filter(date => typeof date === 'string' && date !== '').sort()
  const pricingUpdatedAt = updatedDates.at(-1) ?? DEFAULT_PRICING_UPDATED_AT
  const pricingSource = hasCustom ? t('Custom') : t('Default')
  const pricingCaption = `${t('Estimated from model pricing')} · ${pricingSource} (${pricingUpdatedAt})`

  return h(Dialog, {
    variant: 'anchored',
    local: true,
    label: t('Conversation spend'),
    className: 'bt-spend-pop',
    onClose,
  },
    h('div', { className: 'bt-spend-head' },
      h('span', { className: 'bt-spend-title' }, t('Conversation spend')),
      h('span', { className: 'bt-spend-calls' }, callsLabel)),
    h('div', { className: 'bt-spend-summary' },
      h('div', { className: 'bt-spend-tile' },
        h('div', { className: 'bt-spend-val' }, allUnpriced ? h('span', { className: 'bt-spend-badge-warn' }, t('Unpriced')) : formatUsd(data.cloudSpend)),
        h('div', { className: 'bt-spend-sub' }, t('Cloud spend'))),
      h('div', { className: 'bt-spend-tile bt-spend-tile-local' },
        h('div', { className: 'bt-spend-val' }, data.avoidedCost > 0 ? formatUsd(data.avoidedCost) : '—'),
        h('div', { className: 'bt-spend-sub' }, t('Local avoided')))),
    h('div', { className: 'bt-spend-models' },
      models.map((entry) => {
        const providerId = matchProviderId({ provider: entry.provider, providerName: entry.providerName, model: entry.model, name: entry.name, prefer: 'model' })
        const logo = providerId ? h(ProviderLogo, { provider: entry.provider, providerName: entry.providerName, model: entry.model, name: entry.name, prefer: 'model', size: 13 }) : null
        const right = !entry.priced
          ? h('span', { className: 'bt-spend-badge-warn' }, t('Unpriced'))
          : entry.local
            ? h('span', { className: 'bt-spend-row-local' }, entry.avoidedCost > 0
                ? `${formatUsd(0)} · ${t('saved {amount}', { amount: formatUsd(entry.avoidedCost) })}`
                : `${formatUsd(0)} · ${t('Local')}`)
            : h('span', { className: 'bt-spend-row-amt' }, formatUsd(entry.cost))
        return h('div', { key: entry.key, className: 'bt-spend-row' },
          h('span', { className: 'bt-spend-row-who' },
            h('span', { className: 'bt-spend-row-ico', 'data-local': entry.local ? '' : undefined, 'aria-hidden': true },
              logo ?? (entry.name?.match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toUpperCase()),
            h('span', { className: 'bt-spend-row-name' }, entry.local ? `${entry.name} (${t('Local')})` : entry.name)),
          right)
      })),
    h('div', { className: 'bt-spend-foot' },
      h('div', { className: 'bt-spend-foot-line' },
        h('span', { className: 'bt-spend-budget-txt', title: pricingCaption }, budget?.enabled && budget.limit > 0
          ? t('Daily budget: {used} / {limit} ({pct}%)', { used: budgetUsedText, limit: budgetLimitText, pct: budget.pct })
          : pricingCaption),
        actions?.openSettings
          ? h('button', {
              type: 'button',
              className: 'bt-spend-link',
              onClick: () => { onClose(); actions.openSettings('usage') },
            }, t('Budget & pricing'))
          : null),
      budget?.enabled && budget.limit > 0
        ? h('div', { className: 'bt-spend-bar', 'data-tone': budgetTone },
            h('div', { className: 'bt-spend-bar-fill', style: { width: `${Math.min(100, Math.max(0, budget.pct))}%` } }))
        : null,
      budget?.enabled && budget.limit > 0
        ? h('div', { className: 'bt-spend-foot-line' },
            h('span', { className: 'bt-spend-budget-txt', title: pricingCaption }, pricingCaption))
        : null))
}
