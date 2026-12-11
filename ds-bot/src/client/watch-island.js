// DynamicIsland pod for persistent Watches attached to the active Bot or Group chat.
// Zero polling: reads from the shared events store refreshed only on chat switch or host revision.
import { createElement as h, useState } from 'react'
import { PauseIcon, ResumeIcon, TrashIcon } from './icons.js'
import { IslandPanel, IslandPod } from './ui/island.js'
import { hostText, t } from './i18n.js'
import {
  kindLabel,
  statusLabel,
  WatchIcon,
  watchSourceSummary,
} from './events-format.js'
import {
  getEventsSnapshot,
  refreshWatches,
  removeWatchFromStore,
  subscribeEventsStore,
  upsertWatchInStore,
  useChatWatches,
  watchesForChat,
} from './events-store.js'

export {
  getEventsSnapshot,
  refreshWatches,
  subscribeEventsStore,
  useChatWatches,
  watchesForChat,
}

function islandBarLabel({ items, active, paused }) {
  if (paused > 0 && active > 0) {
    return t('{active} active · {paused} paused', { active, paused })
  }
  if (paused > 0) {
    return paused === 1 ? t('1 watch paused') : t('{count} watches paused', { count: paused })
  }
  if (active === 1 && items[0]?.name) {
    return items[0].name
  }
  return active === 1 ? t('1 watch active') : t('{count} watches active', { count: active })
}

export function WatchIslandPod({ watches, active = 0, paused = 0, errorCount = 0, roster, targetKey = '', actions, readOnly = false, open = false, onToggle, onClose }) {
  const [busyId, setBusyId] = useState(null)
  const [error, setError] = useState('')
  const items = Array.isArray(watches) ? watches : []
  const total = active + paused
  if (total <= 0) return null

  const badgeCount = items.length > 0 ? items.length : total
  const hasPaused = paused > 0
  const label = islandBarLabel({ items, active, paused })
  const meta = !hasPaused && active === 1 && errorCount === 0 ? t('Watching') : undefined

  const runAction = (id, fn) => {
    if (readOnly || busyId !== null) return
    setBusyId(id)
    setError('')
    void Promise.resolve(fn()).then(
      (res) => {
        setBusyId(null)
        if (res?.watch) upsertWatchInStore(res.watch)
      },
      (failure) => {
        setBusyId(null)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const pauseWatch = (watch) => {
    if (typeof actions?.eventsWatchToggle !== 'function') return
    runAction(watch.id, () => actions.eventsWatchToggle(watch.id, false))
  }

  const resumeWatch = (watch) => {
    if (typeof actions?.eventsWatchResume !== 'function') return
    runAction(watch.id, () => actions.eventsWatchResume(watch.id))
  }

  const cancelWatch = (watch) => {
    if (typeof actions?.eventsWatchDelete !== 'function') return
    if (readOnly || busyId !== null) return
    setBusyId(watch.id)
    setError('')
    void Promise.resolve(actions.eventsWatchDelete(watch.id)).then(
      () => {
        setBusyId(null)
        removeWatchFromStore(watch.id)
      },
      (failure) => {
        setBusyId(null)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const openSettings = () => {
    onClose?.()
    actions?.openSettings?.('events', targetKey || undefined)
  }

  const footParts = []
  if (active > 0) footParts.push(active === 1 ? t('1 active') : t('{count} active', { count: active }))
  if (paused > 0) footParts.push(paused === 1 ? t('1 paused') : t('{count} paused', { count: paused }))
  if (errorCount > 0) footParts.push(errorCount === 1 ? t('1 error') : t('{count} errors', { count: errorCount }))
  const footText = footParts.join(' · ')

  return h(IslandPod, {
    dotTone: hasPaused ? 'warn' : 'green',
    icon: h(WatchIcon),
    label,
    meta,
    count: badgeCount > 1 || hasPaused ? badgeCount : undefined,
    open,
    onClick: onToggle,
    barClassName: 'bt-watch-island-bar',
    barAttrs: {
      'data-watch-island': '',
      'data-tone': hasPaused ? 'warn' : 'active',
    },
    panel: open
      ? h(IslandPanel, {
          className: 'bt-watch-island-panel',
          footer: h('div', { className: 'bt-watch-island-foot' },
            h('span', { className: 'bt-watch-island-foot-meta' }, footText),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: openSettings }, t('Manage watches'))),
        },
        error ? h('div', { className: 'bt-watch-island-err', role: 'alert' }, error) : null,
        h('ul', { className: 'bt-watch-island-list' },
          items.map((watch) => {
            const busy = busyId === watch.id
            const isPaused = watch.status === 'paused'
            const source = watchSourceSummary(watch, roster)
            const sub = [kindLabel(watch.kind), source].filter(Boolean).join(' · ')
            return h('li', {
              key: watch.id,
              className: 'bt-watch-island-row',
              'data-watch-id': watch.id,
              'data-status': watch.status,
              'data-busy': busy || undefined,
            },
            h('span', { className: 'bt-watch-island-dot', 'data-status': watch.status, 'aria-hidden': true }),
            h('span', { className: 'bt-watch-island-copy' },
              h('span', { className: 'bt-watch-island-name-row' },
                h('span', { className: 'bt-watch-island-name' }, watch.name),
                isPaused ? h('span', { className: 'bt-watch-island-badge', 'data-tone': 'warn' }, statusLabel(watch.status)) : null,
                watch.status === 'error' ? h('span', { className: 'bt-watch-island-badge', 'data-tone': 'error' }, statusLabel(watch.status)) : null),
              sub ? h('span', { className: 'bt-watch-island-sub' }, sub) : null,
              isPaused && watch.pauseReason
                ? h('span', { className: 'bt-watch-island-reason' }, watch.pauseReason)
                : watch.lastError
                  ? h('span', { className: 'bt-watch-island-reason', 'data-tone': 'error' }, watch.lastError)
                  : null),
            h('span', { className: 'bt-watch-island-acts' },
              isPaused
                ? h('button', {
                    type: 'button',
                    className: 'bt-watch-island-btn',
                    'data-tone': 'warn',
                    disabled: readOnly || busyId !== null,
                    'aria-label': t('Resume watch'),
                    title: t('Resume watch'),
                    onClick: () => resumeWatch(watch),
                  }, h(ResumeIcon))
                : h('button', {
                    type: 'button',
                    className: 'bt-watch-island-btn',
                    disabled: readOnly || busyId !== null,
                    'aria-label': t('Pause watch'),
                    title: t('Pause watch'),
                    onClick: () => pauseWatch(watch),
                  }, h(PauseIcon)),
              h('button', {
                type: 'button',
                className: 'bt-watch-island-btn bt-watch-island-del',
                disabled: readOnly || busyId !== null,
                'aria-label': t('Cancel watch'),
                title: t('Cancel watch'),
                onClick: () => cancelWatch(watch),
              }, h(TrashIcon))))
          })))
      : null,
  })
}
