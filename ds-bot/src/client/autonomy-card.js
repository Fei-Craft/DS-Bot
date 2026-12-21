// Canonical DynamicIsland pod + DeepView cards for Built-In Bot Autonomy.
// Silent and hidden when a Bot is idle/healthy; surfaces only actionable proposals,
// visible controllable pauses, reversible category demotions, and stepped trust suggestions.
import { createElement as h, useId } from 'react'
import { autonomyLabel } from '../shared/autonomy.js'
import { t } from './i18n.js'
import { BoltIcon, CheckIcon } from './icons.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions, useCardAction } from './ui/deep-view-blocks.js'
import { IslandPanel, IslandPod } from './ui/island.js'

function pauseSummary(view) {
  if (!view?.pausedReason) return null
  if (view.pausedReason === 'quiet_hours') {
    const start = view.quietHours?.start ?? '23:00'
    const end = view.quietHours?.end ?? '08:00'
    return {
      title: t('Quiet hours active'),
      detail: `${start}–${end}`,
      actionLabel: t('Resume now'),
      actionPatch: { botId: view.botId, resumeQuietHoursOnce: true },
    }
  }
  if (view.pausedReason === 'budget_exhausted') {
    return {
      title: t('Daily proactive limit reached'),
      detail: `${view.budget?.usedToday ?? 0}/${view.budget?.maxUnpromptedPerDay ?? 3}`,
      actionLabel: t('Reset today'),
      actionPatch: { botId: view.botId, resetBudget: true },
    }
  }
  if (view.pausedReason === 'oscillation_locked') {
    return {
      title: t('Auto-retry paused after repeated errors'),
      detail: null,
      actionLabel: t('Unlock'),
      actionPatch: { botId: view.botId, resetOscillation: true },
    }
  }
  return null
}

function sourceLabel(source) {
  if (source === 'memory') return t('Memory')
  if (source === 'handoff') return t('Hand-off')
  return source ? String(source) : ''
}

export function AutonomyProposalCard({ proposal, actions, readOnly = false }) {
  const titleId = useId()
  const isDecision = proposal.riskTier === 'L2'
  const { busy, error, run } = useCardAction(
    approve => actions.autonomyAnswer(proposal.id, approve),
    { formatError: raw => String(raw ?? '') },
  )
  const detailText = sourceLabel(proposal.source)
  const cleanTitle = String(proposal.title ?? '').trim()
  const cleanSummary = String(proposal.summary ?? '').trim()
  const showSummary = cleanSummary !== '' && cleanSummary !== cleanTitle
  return h(DeepView, {
    wide: true,
    className: 'bt-autonomy-card',
    titleId,
    busy,
    error,
    icon: h('span', { className: 'bt-autonomy-icon', 'aria-hidden': true }, h(BoltIcon)),
    title: cleanTitle,
    detail: detailText || null,
    badge: h('span', { className: 'bt-q-badge bt-autonomy-badge', 'data-tier': isDecision ? 'decision' : 'proposal' },
      isDecision ? t('Decision needed') : t('Proactive proposal')),
    footer: h(DeepViewActions, {
      actions: [
        { key: 'dismiss', label: t('Dismiss'), variant: 'secondary', disabled: busy || readOnly, onClick: () => void run(false) },
        { key: 'approve', label: isDecision ? t('Confirm') : t('Approve'), icon: h(CheckIcon), variant: 'primary', disabled: busy || readOnly, onClick: () => void run(true) },
      ],
    }),
  }, showSummary ? h('p', { className: 'bt-autonomy-summary' }, cleanSummary) : null)
}

function AutonomyNoticeCard({ title, detail, badge, primaryLabel, secondaryLabel = null, onPrimary, onSecondary = null, readOnly = false }) {
  const titleId = useId()
  const { busy, error, run } = useCardAction(fn => fn(), { formatError: raw => String(raw ?? '') })
  const items = [
    ...(secondaryLabel && onSecondary
      ? [{ key: 'secondary', label: secondaryLabel, variant: 'secondary', disabled: busy || readOnly, onClick: () => void run(onSecondary) }]
      : []),
    { key: 'primary', label: primaryLabel, variant: 'primary', disabled: busy || readOnly, onClick: () => void run(onPrimary) },
  ]
  return h(DeepView, {
    wide: true,
    className: 'bt-autonomy-card',
    titleId,
    busy,
    error,
    icon: h('span', { className: 'bt-autonomy-icon', 'aria-hidden': true }, h(BoltIcon)),
    title,
    detail,
    badge: badge ? h('span', { className: 'bt-q-badge bt-autonomy-badge' }, badge) : null,
    footer: h(DeepViewActions, { actions: items }),
  })
}

export function autonomyActionableCount(view) {
  if (!view) return 0
  const pending = Array.isArray(view.pending) ? view.pending.length : 0
  const demotions = Array.isArray(view.demotions) ? view.demotions.length : 0
  const trust = view.trustRecommendation ? 1 : 0
  const pause = pauseSummary(view) ? 1 : 0
  return pending + demotions + trust + pause
}

export function AutonomyIslandPod({ view, open, onToggle, actions, readOnly = false }) {
  const total = autonomyActionableCount(view)
  if (total === 0) return null
  const pending = view.pending ?? []
  const demotions = view.demotions ?? []
  const pause = pauseSummary(view)
  const trust = view.trustRecommendation ?? null
  const hasDecision = pending.some(p => p.riskTier === 'L2')
  const dotTone = hasDecision || pause ? 'warn' : 'star'
  const label = pending.length > 0
    ? t('Proactive proposals')
    : pause
      ? pause.title
      : demotions.length > 0
        ? t('Autonomy adjusted')
        : t('Autonomy suggestion')

  return h(IslandPod, {
    dotTone,
    label,
    count: total,
    open,
    onClick: onToggle,
    barClassName: 'bt-autonomy-island-bar',
    panel: h(IslandPanel, { label: t('Autonomy'), className: 'bt-autonomy-island-panel' },
      pause ? h(AutonomyNoticeCard, {
        key: `pause:${view.pausedReason}`,
        title: pause.title,
        detail: pause.detail,
        badge: t('Paused'),
        primaryLabel: pause.actionLabel,
        readOnly,
        onPrimary: () => actions.autonomyUpdatePolicy(pause.actionPatch),
      }) : null,
      ...pending.map(proposal => h(AutonomyProposalCard, {
        key: proposal.id,
        proposal,
        actions,
        readOnly,
      })),
      ...demotions.map(d => h(AutonomyNoticeCard, {
        key: `demote:${d.category}`,
        title: t('Category switched to proposal-only'),
        detail: d.category,
        badge: t('More controlled'),
        primaryLabel: t('Restore default'),
        readOnly,
        onPrimary: () => actions.autonomyUpdatePolicy({ botId: view.botId, resetCategoryPreference: d.category }),
      })),
      trust ? h(AutonomyNoticeCard, {
        key: `trust:${trust.id}`,
        title: t('Switch to {level}?', { level: t(autonomyLabel(trust.recommendedAutonomy)) }),
        detail: t('{count} recent tasks accepted', { count: trust.acceptedCount }),
        badge: t('Suggestion'),
        secondaryLabel: t('Dismiss'),
        primaryLabel: t('Switch'),
        readOnly,
        onSecondary: () => actions.autonomyUpdatePolicy({ botId: view.botId, dismissTrustRecommendation: trust.id }),
        onPrimary: () => actions.autonomyUpdatePolicy({ botId: view.botId, applyTrustRecommendation: trust.id }),
      }) : null),
  })
}

export const AUTONOMY_CSS = `
.bt-autonomy-card .bt-q-head{gap:12px}
.bt-autonomy-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:10px;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-autonomy-icon svg{width:18px;height:18px}
.bt-autonomy-summary{margin:0;font-size:13px;line-height:19px;color:var(--bt-ink-2);white-space:pre-wrap;word-break:break-word}
.bt-autonomy-badge{display:inline-flex;align-items:center;gap:6px;border-style:solid;border-color:color-mix(in srgb,var(--bt-star) 35%,transparent);color:color-mix(in srgb,var(--bt-star) 82%,var(--bt-ink))}
.bt-autonomy-badge[data-tier=decision]{border-color:color-mix(in srgb,var(--bt-warn) 40%,transparent);color:var(--bt-warn)}
`
