// Headless notification watcher & prefs store split out of notifications.js so cold start
// never imports bot-settings.js (and Settings/Appearance/Model modules) just for `Switch`.
import { useEffect, useRef, useState } from 'react'
import { localeKey, t } from './i18n.js'
import { mainViewSessionOf } from './text.js'
import { NOTIFY_KEY, badgeOf, budgetNoticeText, noticeText, notificationRows, notifyKind, onBudgetAlert, readNotifyPrefs, writeNotifyPrefs } from './notify.js'
import { botRecentOrderKey, cachedTrayBotIcon, ensureTrayBotIcon, selectTrayBots, trayIconKey, trayLabels, workSummaryKey } from './tray-status.js'

const EMPTY_OBJ = Object.freeze({})
const useEmptyObj = () => EMPTY_OBJ
const useEmptyStr = () => ''
const useZero = () => 0

const bridge = () => (typeof window === 'undefined' ? undefined : window.dsBotApp)
const shellNotify = notice => Promise.resolve(bridge()?.notify?.(notice)).catch(() => {})
const readSystemDark = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)').matches
  : false)
const BUDGET_SEEN_KEY = 'ds-bot:budget-alert-seen'
const readBudgetSeen = () => {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage.getItem(BUDGET_SEEN_KEY) } catch { return undefined }
}
const prefsNow = () => readNotifyPrefs(typeof localStorage === 'undefined' ? null : localStorage.getItem(NOTIFY_KEY))
const savePrefs = (next) => {
  try { localStorage.setItem(NOTIFY_KEY, JSON.stringify(next)) } catch { /* storage unavailable */ }
  return next
}

const listeners = new Set()
let current = prefsNow()
let budgetSeen = undefined
const sessionBudgetSeen = new Set()
const budgetDispatchingKeys = new Set()
const isSupersededBySeen = (seen, day, level, rev) => {
  if (typeof seen !== 'string') return false
  const [seenDay, seenLevel, seenRev] = seen.split(':')
  if (seenDay === day && seenLevel === 'exceeded' && level === 'warn') {
    if (rev === '' || seenRev === undefined || Number(seenRev) >= Number(rev)) return true
  }
  return false
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === BUDGET_SEEN_KEY) {
      if (event.key === null) sessionBudgetSeen.clear()
      budgetSeen = event.key === BUDGET_SEEN_KEY
        ? (typeof event.newValue === 'string' ? event.newValue : null)
        : readBudgetSeen()
    }
    if (event.key !== null && event.key !== NOTIFY_KEY) return
    current = prefsNow()
    for (const run of listeners) run()
  })
}

export function useNotifyPrefs() {
  const [, bump] = useState(0)
  useEffect(() => {
    const run = () => bump(value => value + 1)
    listeners.add(run)
    return () => { listeners.delete(run) }
  }, [])
  return current
}

export function changeNotify(change) {
  current = savePrefs(writeNotifyPrefs(current, change))
  for (const run of listeners) run()
  return current
}

export function NotificationWatcher({ useSessions, useSessionStatus, useRoster, useWork, useBotCompletions, useRegistry, actions }) {
  const notifyPrefs = useNotifyPrefs()
  const roster = useRoster(value => value)
  const statuses = useSessionStatus(map => map)
  const completions = (useBotCompletions ?? useEmptyObj)(value => value)
  const registryRev = (useRegistry ?? useZero)(value => value)
  const viewing = useSessions(list => mainViewSessionOf(list)?.id ?? null)
  const recentOrderKey = useSessions(list => botRecentOrderKey(roster, list?.byId))
  const workKey = (useWork ?? useEmptyStr)(workSummaryKey)
  const [systemDark, setSystemDark] = useState(readSystemDark)
  const langToken = localeKey()
  const previous = useRef(new Map())
  const seeded = useRef(false)
  const lastBadge = useRef(null)
  const lastTrayKey = useRef(null)
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const enabledRef = useRef(notifyPrefs.enabled)
  enabledRef.current = notifyPrefs.enabled

  useEffect(() => {
    const shell = bridge()
    const offSession = shell?.onOpenSession?.((sessionId) => {
      actionsRef.current?.closeSettings?.()
      actionsRef.current?.closeMemory?.()
      actionsRef.current?.openSession?.(sessionId)
    })
    const offSettings = shell?.onOpenSettings?.((page) => { actionsRef.current?.openSettings?.(typeof page === 'string' && page !== '' ? page : 'overview') })
    return () => {
      if (typeof offSession === 'function') offSession()
      if (typeof offSettings === 'function') offSettings()
    }
  }, [])

  const dispatchBudgetAlert = (alert) => {
    if (!alert || typeof alert !== 'object') return
    const day = typeof alert.day === 'string' && alert.day !== '' ? alert.day : null
    if (!day) return
    const level = alert.level === 'exceeded' ? 'exceeded' : 'warn'
    const rev = Number.isFinite(alert.at) ? String(alert.at) : ''
    const key = rev !== '' ? `${day}:${level}:${rev}` : `${day}:${level}`
    const stored = readBudgetSeen()
    if (stored !== undefined) budgetSeen = stored
    const seen = budgetSeen
    if (seen === key || sessionBudgetSeen.has(key)) return
    if (isSupersededBySeen(seen, day, level, rev)) return
    if (enabledRef.current !== true) return
    if (budgetDispatchingKeys.has(key)) return
    const markBudgetSeen = () => {
      const latest = readBudgetSeen()
      const currentSeen = latest !== undefined ? latest : budgetSeen
      if (isSupersededBySeen(currentSeen, day, level, rev)) {
        if (latest !== undefined) budgetSeen = latest
        return
      }
      budgetSeen = key
      try { if (typeof localStorage !== 'undefined') localStorage.setItem(BUDGET_SEEN_KEY, key) } catch { /* storage unavailable */ }
    }
    const showInAppNotice = () => {
      if (typeof actionsRef.current?.notice === 'function') {
        actionsRef.current.notice(`${copy.title}: ${copy.body}`, {
          action: { label: t('Usage'), run: () => actionsRef.current?.openSettings?.('usage') },
        })
        return true
      }
      return false
    }
    const copy = budgetNoticeText(alert)
    const shell = bridge()
    if (typeof shell?.notify === 'function') {
      budgetDispatchingKeys.add(key)
      void Promise.resolve()
        .then(() => shell.notify({ settingsPage: 'usage', ...copy }))
        .then((delivered) => {
          if (delivered !== false) {
            markBudgetSeen()
            return
          }
          if (showInAppNotice()) markBudgetSeen()
          else sessionBudgetSeen.add(key)
        }, () => {
          if (showInAppNotice()) markBudgetSeen()
          else sessionBudgetSeen.add(key)
        })
        .finally(() => {
          budgetDispatchingKeys.delete(key)
        })
      return
    }
    if (showInAppNotice()) markBudgetSeen()
  }

  useEffect(() => onBudgetAlert(dispatchBudgetAlert), [])
  useEffect(() => {
    if (roster?.budgetAlert) dispatchBudgetAlert(roster.budgetAlert)
  }, [roster?.budgetAlert])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (event) => { setSystemDark(Boolean(event?.matches ?? media.matches)) }
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', onChange)
      return () => { media.removeEventListener('change', onChange) }
    }
    return undefined
  }, [])

  useEffect(() => {
    const prefs = current
    const open = document.hasFocus?.() !== false && document.visibilityState !== 'hidden'
    const rows = notificationRows({ statuses, roster })
    const next = new Map()
    for (const row of rows) {
      const { id, sessionId, name, group, status: after } = row
      const before = previous.current.get(id) ?? (seeded.current ? {} : undefined)
      next.set(id, after)
      const kind = notifyKind({
        before, after,
        viewing: viewing === sessionId,
        focused: open,
        enabled: prefs.enabled,
        muted: prefs.muted[id] === true,
        group,
      })
      if (kind === undefined) continue
      void shellNotify({ sessionId: id, ...noticeText({ title: name, kind }) })
    }
    if (roster.ready !== false) seeded.current = true
    previous.current = next
    const badge = badgeOf(rows)
    if (badge !== lastBadge.current) {
      lastBadge.current = badge
      bridge()?.setBadge?.(badge)
    }
  }, [statuses, viewing, roster])

  useEffect(() => {
    const shell = bridge()
    if (typeof shell?.setTrayBots !== 'function') return undefined
    const recencyRank = new Map()
    if (recentOrderKey !== '') {
      const ids = recentOrderKey.split(',')
      for (let i = 0; i < ids.length; i += 1) recencyRank.set(ids[i], i)
    }
    const [workingPart = '', waitingPart = ''] = workKey.split('|')
    const work = workingPart === '' && waitingPart === ''
      ? undefined
      : {
          bots: workingPart === '' ? undefined : Object.fromEntries(workingPart.split(',').map(id => [id, true])),
          approvals: waitingPart === '' ? undefined : waitingPart.split(',').map(botId => ({ botId })),
        }
    const selected = selectTrayBots({
      roster, statuses, completions, work, recencyRank,
    })
    const labels = trayLabels()
    const labelsSig = `${labels.recentBots}\0${labels.working}\0${labels.waiting}\0${labels.unread}\0${labels.open}\0${labels.reloadTeam}\0${labels.settings}\0${labels.quit}\0${labels.stopAll}`
    const iconKeys = selected.map(entry => trayIconKey(entry.look, { dark: systemDark }))
    const send = (icons) => {
      const sigParts = [labelsSig]
      const bots = selected.map((entry, index) => {
        const icon = icons[index]
        sigParts.push(`${entry.id}\0${entry.name}\0${entry.role}\0${entry.state}\0${icon ? iconKeys[index] : ''}`)
        return icon
          ? { id: entry.id, name: entry.name, role: entry.role, state: entry.state, icon }
          : { id: entry.id, name: entry.name, role: entry.role, state: entry.state }
      })
      const key = sigParts.join('\n')
      if (key === lastTrayKey.current) return
      lastTrayKey.current = key
      shell.setTrayBots({ bots, labels })
    }

    const immediate = selected.map(entry => cachedTrayBotIcon(entry.look, { dark: systemDark }))
    send(immediate)
    if (immediate.every(icon => icon !== undefined)) return undefined

    let cancelled = false
    void Promise.all(selected.map((entry, index) => (
      immediate[index] !== undefined
        ? Promise.resolve(immediate[index])
        : ensureTrayBotIcon(entry.look, { dark: systemDark })
    ))).then((resolved) => {
      if (!cancelled) send(resolved)
    })
    return () => { cancelled = true }
  }, [roster, statuses, completions, recentOrderKey, workKey, systemDark, langToken, registryRev])

  return null
}

/** Whether this conversation is muted, for the context menu's label. */
export function isMuted(id) {
  return current.muted[id] === true
}
export function toggleMuted(id) {
  return changeNotify({ mute: { id, on: !isMuted(id) } })
}
