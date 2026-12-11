// Display labels, icon, and source/target formatters for persistent Watches & Events.
// Kept separate from `events-store.js` and `icons.js` so cold-start eager bundles stay lean while
// lazy UI surfaces (`events-page.js`, `watch-island.js`, `event-message.js`, `settings.js`) share one source of truth.
import { createElement as h } from 'react'
import { t } from './i18n.js'

// Concentric signal arcs around a live center dot: persistent watches & event streams.
export function WatchIcon(props) {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, ...props },
    h('path', { d: 'M10 10h.01' }),
    h('path', { d: 'M7.2 7.2a4 4 0 0 0 0 5.6' }),
    h('path', { d: 'M12.8 7.2a4 4 0 0 1 0 5.6' }),
    h('path', { d: 'M4.7 4.7a7.5 7.5 0 0 0 0 10.6' }),
    h('path', { d: 'M15.3 4.7a7.5 7.5 0 0 1 0 10.6' }),
  )
}

export const WATCH_KINDS = [
  ['session', 'Bot session'],
  ['room', 'Group chat'],
  ['work', 'Delegated work'],
  ['github', 'GitHub'],
  ['http', 'HTTP'],
  ['folder', 'Folder'],
  ['mail', 'Mail'],
  ['push', 'Local push'],
  ['watchdog', 'Watchdog'],
]

export const WATCH_MODES = [
  ['wake', 'Wake'],
  ['context', 'Context'],
  ['notify', 'Notify'],
]

export const POLLING_KINDS = new Set(['github', 'http', 'folder', 'mail', 'watchdog'])

export function kindLabel(kind) {
  const found = WATCH_KINDS.find(([id]) => id === kind)
  return found ? t(found[1]) : String(kind || t('Watch'))
}

export function modeLabel(mode) {
  const found = WATCH_MODES.find(([id]) => id === mode)
  return found ? t(found[1]) : String(mode || '')
}

export function statusLabel(status) {
  switch (status) {
    case 'active': return t('Active')
    case 'paused': return t('Paused')
    case 'error': return t('Error')
    case 'disabled': return t('Disabled')
    case 'completed': return t('Completed')
    default: return String(status || t('Disabled'))
  }
}

export function statusTone(status) {
  switch (status) {
    case 'active': return 'good'
    case 'paused': return 'warn'
    case 'error': return 'error'
    default: return 'muted'
  }
}

export function watchTargetLabel(target, roster) {
  if (!target || typeof target !== 'object') return ''
  if (target.kind === 'room') {
    const room = roster?.roomsById?.[target.roomId]
    return room?.name ?? target.roomId ?? t('a group chat')
  }
  if (target.kind === 'bot') {
    const bot = roster?.byId?.[target.botId]
    return bot?.name ?? target.botId ?? t('a Bot')
  }
  return ''
}

export function watchSourceSummary(watch, roster) {
  const cfg = watch?.config && typeof watch.config === 'object' ? watch.config : {}
  switch (watch?.kind) {
    case 'session': {
      const bot = roster?.byId?.[cfg.botId]
      const who = bot?.name ?? cfg.botId ?? ''
      const ev = Array.isArray(cfg.eventTypes) && cfg.eventTypes.length > 0 ? cfg.eventTypes.join(', ') : (cfg.eventType || '')
      return [who, ev].filter(Boolean).join(' · ')
    }
    case 'room': {
      const room = roster?.roomsById?.[cfg.roomId]
      const name = room?.name ?? cfg.roomId ?? ''
      return [name, cfg.mentionOnly ? t('Mentions only') : ''].filter(Boolean).join(' · ')
    }
    case 'work': {
      const states = Array.isArray(cfg.states) && cfg.states.length > 0 ? cfg.states.join(', ') : ''
      return [cfg.workId ? `#${String(cfg.workId).replace(/^#/, '')}` : '', states].filter(Boolean).join(' · ')
    }
    case 'github': {
      const pr = cfg.prNumber !== undefined && cfg.prNumber !== null && String(cfg.prNumber) !== ''
        ? `#${String(cfg.prNumber).replace(/^#/, '')}`
        : ''
      const signals = Array.isArray(cfg.signals) && cfg.signals.length > 0 ? cfg.signals.join(', ') : ''
      return [[cfg.repo, pr].filter(Boolean).join(' '), signals].filter(Boolean).join(' · ')
    }
    case 'http': {
      let host = String(cfg.url ?? '').trim()
      try {
        if (host) {
          const parsed = new URL(host)
          host = `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
        }
      } catch { /* keep raw url */ }
      return [host, cfg.mode || ''].filter(Boolean).join(' · ')
    }
    case 'folder':
      return [cfg.path, cfg.glob].filter(Boolean).join(' · ')
    case 'mail':
      return [cfg.from, cfg.subject, cfg.folder].filter(Boolean).join(' · ')
    case 'push':
      return [cfg.topic || cfg.channel || ''].filter(Boolean).join(' · ')
    case 'watchdog': {
      const bot = roster?.byId?.[cfg.targetBotId]
      const who = bot?.name ?? cfg.targetBotId ?? ''
      const timeout = Number.isFinite(Number(cfg.timeoutSec)) && Number(cfg.timeoutSec) > 0 ? `${Math.round(Number(cfg.timeoutSec))}s` : ''
      return [who, timeout, cfg.condition].filter(Boolean).join(' · ')
    }
    default:
      return ''
  }
}
