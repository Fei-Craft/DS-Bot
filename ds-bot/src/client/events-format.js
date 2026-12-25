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

export const SESSION_EVENT_OPTIONS = [
  ['turn_done', 'Turn done'],
  ['idle', 'Idle'],
  ['blocked', 'Blocked'],
  ['error', 'Error'],
  ['reply', 'Reply'],
  ['part_switch', 'Part switch'],
]
export const DEFAULT_SESSION_EVENTS = ['turn_done', 'blocked', 'error']

export const ROOM_EVENT_OPTIONS = [
  ['message', 'New message'],
  ['member_done', 'Member done'],
  ['goal_change', 'Goal change'],
  ['task_change', 'Task change'],
]
export const DEFAULT_ROOM_EVENTS = ['message', 'member_done', 'goal_change', 'task_change']

export const WORK_EVENT_OPTIONS = [
  ['completed', 'Completed'],
  ['blocked', 'Blocked'],
  ['failed', 'Failed'],
  ['stale', 'Stale'],
]
export const DEFAULT_WORK_EVENTS = ['completed', 'blocked', 'failed']

export const GITHUB_WATCH_OPTIONS = [
  ['pr_ci', 'PR CI'],
  ['pr_review', 'PR reviews'],
  ['pr_state', 'PR state'],
  ['issues', 'Issues'],
  ['events', 'Repo events'],
]
export const DEFAULT_GITHUB_WATCH = ['pr_ci', 'pr_review', 'pr_state']

export const HTTP_MODE_OPTIONS = [
  ['both', 'Health & change'],
  ['health', 'Health check'],
  ['change', 'On change'],
  ['rss', 'RSS / Atom'],
]

export const HTTP_METHOD_OPTIONS = [
  ['GET', 'GET'],
  ['HEAD', 'HEAD'],
]

export const POLLING_KINDS = new Set(['github', 'http', 'folder', 'mail', 'watchdog'])

export const INTERNAL_SOURCE_KINDS = new Set(['session', 'work', 'room', 'watchdog', 'host', 'team'])
export const EXTERNAL_SOURCE_KINDS = new Set(['github', 'http', 'folder', 'mail', 'push', 'api', 'external'])

// Mirrors `ds-bot/src/host/events/envelope.js:normalizeTrust` (fail-closed).
export function isExternalEventTrust(env) {
  if (!env || typeof env !== 'object') return false
  if (env.source?.actorTrusted === false || env.actorTrusted === false) return true
  const rawTrust = typeof env.trust === 'string' ? env.trust.trim().toLowerCase() : ''
  if (rawTrust === 'external_untrusted' || rawTrust === 'external') return true
  if (rawTrust === 'internal' || rawTrust === 'team') return false
  const kind = String(env.source?.kind ?? env.sourceKind ?? env.watchKind ?? '').trim().toLowerCase()
  return !INTERNAL_SOURCE_KINDS.has(kind)
}

export function formatWatchDuration(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return ''
  const sec = Math.round(n)
  if (sec < 60) return `${sec}s`
  if (sec % 3600 === 0) return `${sec / 3600}h`
  if (sec > 3600 && sec % 60 === 0) return `${Math.floor(sec / 3600)}h ${(sec % 3600) / 60}m`
  if (sec % 60 === 0) return `${sec / 60}m`
  if (sec > 60) return `${Math.floor(sec / 60)}m ${sec % 60}s`
  return `${sec}s`
}

function humanizeToken(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  if (!text.includes('_')) return text
  const words = text.replace(/_/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : ''
}

export const DEFAULT_WATCH_INTERVALS = Object.freeze({
  github: 90,
  http: 60,
  folder: 15,
  mail: 120,
  watchdog: 15,
  work: 15,
})

function optionLabel(options, value) {
  const found = options.find(([id]) => id === value)
  return found ? t(found[1]) : String(value || '')
}

function listOptionLabels(options, list) {
  if (!Array.isArray(list) || list.length === 0) return ''
  return list.map(item => optionLabel(options, item)).filter(Boolean).join(', ')
}

export function kindLabel(kind) {
  const found = WATCH_KINDS.find(([id]) => id === kind)
  return found ? t(found[1]) : String(kind || t('Watch'))
}

export function modeLabel(mode) {
  const found = WATCH_MODES.find(([id]) => id === mode)
  return found ? t(found[1]) : String(mode || '')
}

export function httpModeLabel(mode) {
  if (!mode) return ''
  const found = HTTP_MODE_OPTIONS.find(([id]) => id === mode)
  return found ? t(found[1]) : humanizeToken(mode)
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
      const events = Array.isArray(cfg.events) && cfg.events.length > 0
        ? listOptionLabels(SESSION_EVENT_OPTIONS, cfg.events)
        : (Array.isArray(cfg.eventTypes) && cfg.eventTypes.length > 0 ? cfg.eventTypes.join(', ') : (cfg.eventType || ''))
      return [who, events, cfg.ignoreSelf === false ? t('Include self') : ''].filter(Boolean).join(' · ')
    }
    case 'room': {
      const room = roster?.roomsById?.[cfg.roomId]
      const name = room?.name ?? cfg.roomId ?? ''
      const events = listOptionLabels(ROOM_EVENT_OPTIONS, cfg.events)
      return [name, events, cfg.ignoreSelf === false ? t('Include self') : ''].filter(Boolean).join(' · ')
    }
    case 'work': {
      const refRaw = cfg.workRef || cfg.workId || ''
      const ref = refRaw ? `#${String(refRaw).replace(/^#/, '')}` : ''
      const events = Array.isArray(cfg.events) && cfg.events.length > 0
        ? listOptionLabels(WORK_EVENT_OPTIONS, cfg.events)
        : (Array.isArray(cfg.states) && cfg.states.length > 0 ? cfg.states.join(', ') : '')
      const stale = Array.isArray(cfg.events) && cfg.events.includes('stale')
        ? formatWatchDuration(cfg.staleAfterSec)
        : ''
      return [ref, events, stale].filter(Boolean).join(' · ')
    }
    case 'github': {
      const prs = Array.isArray(cfg.prNumbers) && cfg.prNumbers.length > 0
        ? cfg.prNumbers.map(n => `#${String(n).replace(/^#/, '')}`).join(', ')
        : (cfg.prNumber !== undefined && cfg.prNumber !== null && String(cfg.prNumber) !== ''
            ? `#${String(cfg.prNumber).replace(/^#/, '')}`
            : '')
      const signals = Array.isArray(cfg.watch) && cfg.watch.length > 0
        ? listOptionLabels(GITHUB_WATCH_OPTIONS, cfg.watch)
        : (Array.isArray(cfg.signals) && cfg.signals.length > 0 ? cfg.signals.join(', ') : '')
      return [[cfg.repo, prs].filter(Boolean).join(' '), signals].filter(Boolean).join(' · ')
    }
    case 'http': {
      let host = String(cfg.url ?? '').trim()
      try {
        if (host) {
          const parsed = new URL(host)
          host = `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
        }
      } catch { /* keep raw url */ }
      const method = cfg.method && String(cfg.method).toUpperCase() !== 'GET' ? String(cfg.method).toUpperCase() : ''
      return [method, host, httpModeLabel(cfg.mode)].filter(Boolean).join(' · ')
    }
    case 'folder': {
      const exts = Array.isArray(cfg.extensions) && cfg.extensions.length > 0
        ? cfg.extensions.join(', ')
        : (cfg.glob || '')
      return [cfg.path, exts].filter(Boolean).join(' · ')
    }
    case 'mail':
      return [cfg.from, cfg.subject, cfg.folder].filter(Boolean).join(' · ')
    case 'push': {
      const match = cfg.match && typeof cfg.match === 'object' ? cfg.match : cfg
      const evTypes = Array.isArray(match.eventTypes) && match.eventTypes.length > 0 ? match.eventTypes.join(', ') : ''
      const keywords = Array.isArray(match.keywords) && match.keywords.length > 0 ? match.keywords.join(', ') : ''
      return [match.sourceId || match.topic || match.channel || '', match.threadKey || '', evTypes, keywords].filter(Boolean).join(' · ')
    }
    case 'watchdog': {
      const botId = cfg.botId ?? cfg.targetBotId ?? ''
      const bot = roster?.byId?.[botId]
      const who = bot?.name ?? botId ?? ''
      const workRaw = cfg.workRef || cfg.workId || ''
      const work = workRaw ? `#${String(workRaw).replace(/^#/, '')}` : ''
      const rawStale = cfg.staleAfterSec ?? cfg.timeoutSec
      const stale = formatWatchDuration(rawStale)
      return [who, work, stale].filter(Boolean).join(' · ')
    }
    default:
      return ''
  }
}
