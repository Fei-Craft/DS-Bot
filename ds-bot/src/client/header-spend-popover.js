// Conversation header spend pill and anchored breakdown popover.
// Kept separate from header.js so the desktop cold-start bundle does not eagerly
// pull HeaderSpendPill, provider-logo-data.js (~92 KiB), and usage-data.js/usage-pricing.js (~24 KiB).
import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { Dialog } from './ui/dialog.js'
import { useScrollFade } from './ui/scroll-fade.js'
import { ProviderLogo, matchProviderId } from './provider-logos.js'
import { DEFAULT_PRICING_UPDATED_AT, compact, formatUsd } from '../shared/usage-data.js'
import { elapsedLabel } from './text.js'
import { onUsageUpdated } from './usage-events.js'
import { t } from './i18n.js'

const USAGE_UPDATED_DEBOUNCE_MS = 250
const INCOMPLETE_RETRY_MS = 1500
const INCOMPLETE_MAX_RETRIES = 2

const SpendChevron = () => h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M4 6l4 4 4-4' }))

function conversationSessionIdsFor(sessionId, roster) {
  const ids = new Set()
  if (typeof sessionId !== 'string' || sessionId === '') return ids
  ids.add(sessionId)
  const bot = roster?.byId?.[sessionId]
  if (bot) {
    const foregroundIds = [
      bot.id,
      bot.sessionId,
      ...(bot.parts ?? []),
      ...(bot.segments ?? []).map(segment => segment?.sessionId),
    ].filter(id => typeof id === 'string' && id !== '')
    if (foregroundIds.includes(sessionId)) {
      for (const id of foregroundIds) ids.add(id)
    } else {
      for (const task of bot.tasks ?? []) {
        const taskIds = [
          task?.sessionId,
          ...(task?.parts ?? []),
          ...(task?.segments ?? []).map(segment => segment?.sessionId),
        ].filter(id => typeof id === 'string' && id !== '')
        if (taskIds.includes(sessionId)) {
          for (const id of taskIds) ids.add(id)
          break
        }
      }
    }
  }
  const room = roster?.roomsById?.[sessionId]
  if (room) {
    const roomIds = [
      room.id,
      room.sessionId,
      ...(room.ownParts ?? []),
      ...(room.parts ?? []).map(part => (typeof part === 'string' ? part : part?.sessionId)),
      ...Object.values(room.sessions ?? {}),
      ...Object.values(room.segments ?? {}).flat().map(segment => segment?.sessionId),
    ].filter(id => typeof id === 'string' && id !== '')
    for (const id of roomIds) ids.add(id)
  }
  return ids
}

function formatPillUsd(amount) {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—'
  const value = Math.max(0, amount)
  if (value === 0) return '$0.00'
  if (value >= 0.01) return `$${value.toFixed(2)}`
  if (value >= 0.0001) return `$${value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`
  return '<$0.0001'
}

export function HeaderSpendPill({ sessionId, running = false, roster, actions }) {
  const [data, setData] = useState(null)
  const [open, setOpen] = useState(false)
  const [rev, setRev] = useState(0)
  const wrapRef = useRef(null)
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const prevRunning = useRef(running)
  const incompleteRetriesRef = useRef(0)
  const pricingSig = useMemo(() => JSON.stringify(roster?.prefs?.usagePricing ?? null), [roster?.prefs?.usagePricing])
  const budgetSig = useMemo(() => JSON.stringify(roster?.prefs?.usageBudget ?? null), [roster?.prefs?.usageBudget])
  const budgetEnabled = roster?.prefs?.usageBudget?.enabled === true
  const relatedSessionIds = useMemo(() => conversationSessionIdsFor(sessionId, roster), [sessionId, roster])
  const usageFilterRef = useRef({ relatedSessionIds, budgetEnabled })

  useEffect(() => {
    usageFilterRef.current = { relatedSessionIds, budgetEnabled }
  }, [relatedSessionIds, budgetEnabled])

  useEffect(() => {
    setOpen(false)
    setData(null)
    incompleteRetriesRef.current = 0
  }, [sessionId])

  useEffect(() => {
    const wasRunning = prevRunning.current
    prevRunning.current = running
    if (wasRunning && !running) setRev(n => n + 1)
  }, [running])

  useEffect(() => {
    let debounceTimer
    const off = onUsageUpdated((payload) => {
      const updatedId = typeof payload?.sessionId === 'string' && payload.sessionId !== '' ? payload.sessionId : null
      const ownerId = typeof payload?.ownerSessionId === 'string' && payload.ownerSessionId !== '' ? payload.ownerSessionId : null
      const { relatedSessionIds: ids, budgetEnabled: trackBudget } = usageFilterRef.current
      if (updatedId && !trackBudget && !ids.has(updatedId) && !(ownerId && ids.has(ownerId))) return
      clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => { setRev(n => n + 1) }, USAGE_UPDATED_DEBOUNCE_MS)
    })
    return () => {
      clearTimeout(debounceTimer)
      off()
    }
  }, [sessionId])

  useEffect(() => {
    let timer
    let stopped = false
    const scheduleMidnight = () => {
      const now = new Date()
      const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1)
      const delay = Math.max(1000, nextMidnight.getTime() - now.getTime())
      timer = setTimeout(() => {
        if (stopped) return
        setRev(n => n + 1)
        scheduleMidnight()
      }, delay)
    }
    scheduleMidnight()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    if (!sessionId || typeof actionsRef.current?.sessionUsage !== 'function') return undefined
    let cancelled = false
    let retryTimer
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    void Promise.resolve(actionsRef.current.sessionUsage(sessionId, controller?.signal)).then((result) => {
      if (cancelled || !result || typeof result !== 'object') return
      setData(result)
      if (result.incomplete === true) {
        if (incompleteRetriesRef.current < INCOMPLETE_MAX_RETRIES) {
          incompleteRetriesRef.current += 1
          retryTimer = setTimeout(() => {
            if (!cancelled) setRev(n => n + 1)
          }, INCOMPLETE_RETRY_MS)
        }
      } else {
        incompleteRetriesRef.current = 0
      }
    }, () => {})
    return () => {
      cancelled = true
      clearTimeout(retryTimer)
      controller?.abort()
    }
  }, [sessionId, rev, pricingSig, budgetSig])

  if (!data || !(data.calls > 0)) return null

  const allUnpriced = data.unpricedCount > 0 && !(data.cloudSpend > 0) && !(data.localTokens > 0)
  const partialUnpriced = data.unpricedCount > 0 && !allUnpriced
  const spendText = partialUnpriced ? `${formatPillUsd(data.cloudSpend)}+` : formatPillUsd(data.cloudSpend)
  const budget = data.dailyBudget
  const budgetTone = budget?.exceeded ? 'danger' : budget?.warned ? 'warn' : 'ok'
  const dotTone = allUnpriced || partialUnpriced || budget?.warned || budget?.exceeded ? 'warn' : data.localShare > 0 ? 'local' : 'cloud'
  const callsLabel = data.calls === 1 ? t('1 call') : t('{count} calls', { count: data.calls })
  const pillTitle = partialUnpriced ? t('{count} unpriced', { count: data.unpricedCount }) : undefined

  return h('div', { ref: wrapRef, className: 'bt-spend-wrap' },
    h('button', {
      type: 'button',
      className: 'bt-spend-pill',
      'aria-expanded': open,
      'aria-haspopup': 'dialog',
      'aria-label': t('Conversation spend'),
      title: pillTitle,
      onClick: () => setOpen(v => !v),
    },
      h('span', { className: 'bt-spend-dot', 'data-tone': dotTone, 'aria-hidden': true }),
      h('span', { className: 'bt-spend-text' },
        allUnpriced
          ? t('Unpriced')
          : data.localShare > 0
            ? h(Fragment, null, spendText, h('span', { className: 'bt-spend-local-part' }, ` · ${t('{pct}% local', { pct: data.localShare })}`))
            : spendText),
      h('span', { className: 'bt-spend-chev', 'aria-hidden': true }, h(SpendChevron))),
    open
      ? h(HeaderSpendPopover, {
          data,
          allUnpriced,
          budget,
          budgetTone,
          callsLabel,
          actions,
          anchorRef: wrapRef,
          onClose: () => setOpen(false),
        })
      : null)
}

export function HeaderSpendPopover({ data, allUnpriced, budget, budgetTone, callsLabel, actions, anchorRef, onClose }) {
  const modelsRef = useRef(null)
  const hasUnpricedBudget = budget?.unit !== 'tokens' && (budget?.unpricedTokens ?? 0) > 0
  const allUnpricedBudget = hasUnpricedBudget && !((budget?.used ?? 0) > 0)
  const budgetUsedRaw = budget?.unit === 'tokens' ? compact(budget.used ?? 0) : formatUsd(budget?.used ?? 0)
  const budgetUsedText = allUnpricedBudget ? t('Unpriced') : (hasUnpricedBudget ? `${budgetUsedRaw}+` : budgetUsedRaw)
  const budgetLimitText = budget?.unit === 'tokens' ? compact(budget.limit ?? 0) : formatUsd(budget?.limit ?? 0)
  const turns = Number.isFinite(data.turns) && data.turns > 0 ? data.turns : 0
  const durationMs = Number.isFinite(data.durationMs) && data.durationMs >= 1000 ? data.durationMs : 0
  const metaParts = []
  if (turns > 0) metaParts.push(turns === 1 ? t('1 turn') : t('{count} turns', { count: turns }))
  if (durationMs > 0) metaParts.push(elapsedLabel(durationMs))
  metaParts.push(callsLabel)
  const metaLabel = metaParts.join(' · ')
  const models = data.models ?? []
  useScrollFade(modelsRef, { axis: 'y', active: models.length > 0, syncKey: models.length })
  const hasCustom = models.some(entry => entry.source === 'custom')
  const updatedDates = models.map(entry => entry.updatedAt).filter(date => typeof date === 'string' && date !== '').sort()
  const pricingUpdatedAt = updatedDates.at(-1) ?? DEFAULT_PRICING_UPDATED_AT
  const pricingCaption = allUnpriced && !hasCustom
    ? `${t('Estimated from model pricing')} · ${t('Unpriced')}`
    : `${t('Estimated from model pricing')} · ${hasCustom ? t('Custom') : t('Default')} (${pricingUpdatedAt})`

  const partialUnpriced = data.unpricedCount > 0 && !allUnpriced
  const cloudSpendVal = allUnpriced || (partialUnpriced && !(data.cloudSpend > 0))
    ? h('span', { className: 'bt-spend-badge-warn' }, t('Unpriced'))
    : partialUnpriced
      ? `${formatUsd(data.cloudSpend)}+`
      : formatUsd(data.cloudSpend)

  return h(Dialog, {
    variant: 'anchored',
    local: true,
    anchor: anchorRef ? { within: [anchorRef] } : undefined,
    label: t('Conversation spend'),
    className: 'bt-spend-pop',
    onClose,
  },
    h('div', { className: 'bt-spend-head' },
      h('span', { className: 'bt-spend-title' }, t('Conversation spend')),
      h('span', { className: 'bt-spend-calls' }, metaLabel)),
    h('div', { className: 'bt-spend-summary' },
      h('div', { className: 'bt-spend-tile' },
        h('div', { className: 'bt-spend-val' }, cloudSpendVal),
        h('div', { className: 'bt-spend-sub' }, t('Cloud spend'))),
      h('div', { className: 'bt-spend-tile bt-spend-tile-local' },
        h('div', { className: 'bt-spend-val' }, data.avoidedCost > 0 ? formatUsd(data.avoidedCost) : '—'),
        h('div', { className: 'bt-spend-sub' }, t('Local avoided')))),
    h('div', { ref: modelsRef, className: 'bt-spend-models' },
      models.map((entry) => {
        const providerId = matchProviderId({ provider: entry.provider, providerName: entry.providerName, model: entry.model, name: entry.name, prefer: 'model' })
        const logo = providerId ? h(ProviderLogo, { provider: entry.provider, providerName: entry.providerName, model: entry.model, name: entry.name, prefer: 'model', size: 13 }) : null
        const isLocalAgent = entry.source === 'local-agent'
        const isSubscription = entry.source === 'subscription'
        const right = !entry.priced
          ? h('span', { className: 'bt-spend-badge-warn' }, t('Unpriced'))
          : entry.local
            ? h('span', { className: 'bt-spend-row-local' }, entry.avoidedCost > 0
                ? `${formatUsd(0)} · ${t('saved {amount}', { amount: formatUsd(entry.avoidedCost) })}`
                : `${formatUsd(0)} · ${t('Local')}`)
            : isLocalAgent
              ? h('span', { className: 'bt-spend-row-amt' }, t('Local agent'))
              : isSubscription
                ? h('span', { className: 'bt-spend-row-amt' }, t('Subscription'))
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
          ? (allUnpricedBudget
              ? t('Daily budget: {used} / {limit}', { used: budgetUsedText, limit: budgetLimitText })
              : t('Daily budget: {used} / {limit} ({pct}%)', { used: budgetUsedText, limit: budgetLimitText, pct: budget.pct }))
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
