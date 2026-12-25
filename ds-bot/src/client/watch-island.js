// DynamicIsland pod for persistent Watches attached to the active Bot or Group chat.
// Zero polling: reads from the shared events store refreshed only on chat switch or host revision.
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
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
  clearDisabledWatchUndo,
  DISABLED_UNDO_MS,
  getEventsSnapshot,
  pauseDisabledWatchUndoTimer,
  refreshWatches,
  removeWatchFromStore,
  setDisabledWatchUndo,
  subscribeEventsStore,
  targetKeyOf,
  upsertWatchInStore,
  useChatWatches,
  watchesForChat,
} from './events-store.js'

export {
  clearDisabledWatchUndo,
  getEventsSnapshot,
  refreshWatches,
  setDisabledWatchUndo,
  subscribeEventsStore,
  useChatWatches,
  watchesForChat,
}

function statusParts({ active, paused, errorCount }) {
  const parts = []
  if (active > 0) parts.push({ key: 'active', tone: 'active', text: active === 1 ? t('1 active') : t('{count} active', { count: active }) })
  if (paused > 0) parts.push({ key: 'paused', tone: 'warn', text: paused === 1 ? t('1 paused') : t('{count} paused', { count: paused }) })
  if (errorCount > 0) parts.push({ key: 'error', tone: 'error', text: errorCount === 1 ? t('1 error') : t('{count} errors', { count: errorCount }) })
  return parts
}

function renderStatusSummary(parts) {
  return parts.map((part, idx) => h(Fragment, { key: part.key },
    idx > 0 ? h('span', { className: 'bt-watch-island-sep', 'aria-hidden': true }, ' · ') : null,
    h('span', { className: 'bt-watch-island-seg', 'data-tone': part.tone }, part.text)))
}

function islandBarLabel({ items, active, paused, errorCount, undo }) {
  const total = active + paused + errorCount
  if (total === 0 && undo) {
    return t('Disabled "{name}"', { name: undo.name })
  }
  if (errorCount > 0 && active === 0 && paused === 0) {
    return errorCount === 1 ? t('1 watch error') : t('{count} watch errors', { count: errorCount })
  }
  const parts = statusParts({ active, paused, errorCount })
  if (parts.length > 1) {
    return renderStatusSummary(parts)
  }
  if (paused > 0) {
    return paused === 1 ? t('1 watch paused') : t('{count} watches paused', { count: paused })
  }
  if (active === 1 && items[0]?.name) {
    return items[0].name
  }
  return active === 1 ? t('1 watch active') : t('{count} watches active', { count: active })
}

const inFlightWatchMutations = new Map()
const inFlightListeners = new Set()
const notifyInFlight = () => { for (const fn of inFlightListeners) fn() }
const setWatchInFlight = (id, targetKey) => {
  if (!id) return
  inFlightWatchMutations.set(id, targetKey)
  notifyInFlight()
}
const clearWatchInFlight = (id, targetKey) => {
  if (!id || inFlightWatchMutations.get(id) !== targetKey) return
  inFlightWatchMutations.delete(id)
  notifyInFlight()
}
const hasInFlightForTarget = (targetKey) => {
  for (const tk of inFlightWatchMutations.values()) {
    if (tk === targetKey) return true
  }
  return false
}

export function WatchIslandPod({
  watches,
  active = 0,
  paused = 0,
  errorCount = 0,
  undo,
  roster,
  targetKey = '',
  actions,
  readOnly = false,
  open = false,
  onToggle,
  onClose,
}) {
  const [, bumpInFlight] = useState(0)
  useEffect(() => {
    const onChange = () => bumpInFlight(n => n + 1)
    inFlightListeners.add(onChange)
    return () => { inFlightListeners.delete(onChange) }
  }, [])
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)
  const [localUndo, setLocalUndo] = useState(null)
  const [errorState, setErrorState] = useState(() => ({ targetKey: '', message: '' }))
  const [undoErrorState, setUndoErrorState] = useState(() => ({ targetKey: '', undoId: '', message: '' }))
  const localUndoAbsentRef = useRef({ id: null, absent: false })
  const targetKeyRef = useRef(targetKey)
  targetKeyRef.current = targetKey
  const openRef = useRef(open)
  openRef.current = open
  const isControlledUndo = undo !== undefined
  const items = Array.isArray(watches) ? watches : []
  const busyId = (() => {
    for (const [id, tk] of inFlightWatchMutations.entries()) {
      if (tk === targetKey) return id
    }
    return null
  })()
  const error = errorState.targetKey === targetKey ? errorState.message : ''
  const clearError = () => setErrorState(prev => (prev.message === '' && prev.targetKey === '' ? prev : { targetKey: '', message: '' }))
  const clearUndoError = () => setUndoErrorState(prev => (
    prev.message === '' && prev.undoId === '' && prev.targetKey === '' ? prev : { targetKey: '', undoId: '', message: '' }
  ))

  if (!isControlledUndo && localUndo) {
    if (localUndoAbsentRef.current.id !== localUndo.id) {
      localUndoAbsentRef.current = { id: localUndo.id, absent: false }
    }
    if (!items.some(w => w?.id === localUndo.id)) {
      localUndoAbsentRef.current.absent = true
    }
  } else {
    localUndoAbsentRef.current = { id: null, absent: false }
  }
  const localUndoReenabled = Boolean(
    !isControlledUndo
    && localUndo
    && localUndoAbsentRef.current.absent
    && items.some(w => w?.id === localUndo.id),
  )

  useEffect(() => {
    if (!confirmDeleteId) return undefined
    const timer = setTimeout(() => setConfirmDeleteId(null), 3000)
    timer?.unref?.()
    return () => clearTimeout(timer)
  }, [confirmDeleteId])

  useEffect(() => {
    if (!open) {
      setConfirmDeleteId(null)
      setLocalUndo(null)
      clearError()
    }
  }, [open])

  useEffect(() => {
    setConfirmDeleteId(null)
    setLocalUndo(null)
    clearError()
    clearUndoError()
  }, [targetKey])

  useEffect(() => {
    if (isControlledUndo || !localUndo || busyId === localUndo.id) return undefined
    const id = localUndo.id
    const timer = setTimeout(() => {
      setLocalUndo(prev => (prev?.id === id ? null : prev))
    }, DISABLED_UNDO_MS)
    timer?.unref?.()
    return () => clearTimeout(timer)
  }, [isControlledUndo, localUndo, busyId])

  useEffect(() => {
    if (localUndoReenabled) setLocalUndo(null)
  }, [localUndoReenabled])

  const activeUndo = isControlledUndo ? undo : (localUndoReenabled ? null : localUndo)
  const activeUndoId = activeUndo?.id ?? ''
  useEffect(() => {
    setUndoErrorState(prev => (
      prev.undoId !== '' && prev.undoId !== activeUndoId ? { targetKey: '', undoId: '', message: '' } : prev
    ))
  }, [activeUndoId])
  const compactUndoError = activeUndo?.error
    || (undoErrorState.targetKey === targetKey && undoErrorState.undoId === activeUndoId ? undoErrorState.message : '')
  const total = active + paused + errorCount
  if (total <= 0 && !activeUndo) return null

  const hasError = errorCount > 0
  const hasPaused = paused > 0
  const barTone = hasError ? 'error' : hasPaused ? 'warn' : total > 0 ? 'active' : 'muted'
  const label = islandBarLabel({ items, active, paused, errorCount, undo: activeUndo })
  const meta = total > 0 && !hasPaused && !hasError && active === 1 ? t('Watching') : undefined

  const runAction = (id, fn, onSuccess, onError, onStaleError) => {
    const actionTargetKey = targetKey
    if (readOnly || inFlightWatchMutations.has(id) || hasInFlightForTarget(actionTargetKey)) return
    setWatchInFlight(id, actionTargetKey)
    clearError()
    clearUndoError()
    let callPromise
    try {
      callPromise = Promise.resolve(fn())
    } catch (failure) {
      callPromise = Promise.reject(failure)
    }
    void callPromise.then(
      (res) => {
        clearWatchInFlight(id, actionTargetKey)
        if (res?.watch) upsertWatchInStore(res.watch)
        onSuccess?.(res, actionTargetKey)
      },
      (failure) => {
        clearWatchInFlight(id, actionTargetKey)
        const message = hostText(failure?.message ?? String(failure))
        if (targetKeyRef.current !== actionTargetKey) {
          onStaleError?.(message, actionTargetKey)
          return
        }
        if (openRef.current) {
          setErrorState({ targetKey: actionTargetKey, message })
        }
        onError?.(message, actionTargetKey)
      },
    )
  }

  const disableWatch = (watch) => {
    if (typeof actions?.eventsWatchToggle !== 'function') return
    setConfirmDeleteId(null)
    runAction(
      watch.id,
      () => actions.eventsWatchToggle(watch.id, false),
      (_res, actionTargetKey) => {
        const entry = {
          id: watch.id,
          name: watch.name,
          targetKey: actionTargetKey || targetKeyOf(watch.target),
        }
        setDisabledWatchUndo(entry)
        if (!isControlledUndo && targetKeyRef.current === actionTargetKey) {
          localUndoAbsentRef.current = { id: entry.id, absent: false }
          setLocalUndo(entry)
        }
      },
    )
  }

  const undoDisable = (entry) => {
    if (!entry || typeof actions?.eventsWatchToggle !== 'function') return
    if (readOnly || busyId !== null) return
    setConfirmDeleteId(null)
    // Pause the auto-dismiss timer while the Undo RPC is in flight so a slow
    // request never unmounts the compact bar before an error can surface.
    pauseDisabledWatchUndoTimer(entry.id)
    if (entry.error) {
      setDisabledWatchUndo({ id: entry.id, name: entry.name, targetKey: entry.targetKey }, { ttlMs: 0 })
    }
    runAction(
      entry.id,
      () => actions.eventsWatchToggle(entry.id, true),
      () => {
        clearUndoError()
        clearDisabledWatchUndo(entry.id)
        if (!isControlledUndo) setLocalUndo(prev => (prev?.id === entry.id ? null : prev))
      },
      (message, actionTargetKey) => {
        setUndoErrorState({ targetKey: actionTargetKey, undoId: entry.id, message })
        // Persist error onto the store entry and renew the undo window so even a
        // remounted compact bar preserves the failure message and Retry button.
        setDisabledWatchUndo({ id: entry.id, name: entry.name, targetKey: entry.targetKey, error: message })
      },
      (message) => {
        // User switched chats while Undo was in flight and the timer was paused:
        // restore a bounded expiry window (or clear on expiry) so store state never leaks.
        setDisabledWatchUndo({ id: entry.id, name: entry.name, targetKey: entry.targetKey, error: message })
      },
    )
  }

  const resumeWatch = (watch) => {
    if (typeof actions?.eventsWatchResume !== 'function') return
    setConfirmDeleteId(null)
    runAction(watch.id, () => actions.eventsWatchResume(watch.id))
  }

  const deleteWatch = (watch) => {
    if (typeof actions?.eventsWatchDelete !== 'function') return
    const actionTargetKey = targetKey
    if (readOnly || inFlightWatchMutations.has(watch.id) || hasInFlightForTarget(actionTargetKey)) return
    if (confirmDeleteId !== watch.id) {
      setConfirmDeleteId(watch.id)
      return
    }
    setConfirmDeleteId(null)
    setWatchInFlight(watch.id, actionTargetKey)
    clearError()
    let delPromise
    try {
      delPromise = Promise.resolve(actions.eventsWatchDelete(watch.id))
    } catch (failure) {
      delPromise = Promise.reject(failure)
    }
    void delPromise.then(
      () => {
        clearWatchInFlight(watch.id, actionTargetKey)
        removeWatchFromStore(watch.id)
        if (!isControlledUndo) setLocalUndo(prev => (prev?.id === watch.id ? null : prev))
      },
      (failure) => {
        clearWatchInFlight(watch.id, actionTargetKey)
        if (targetKeyRef.current === actionTargetKey && openRef.current) {
          setErrorState({ targetKey: actionTargetKey, message: hostText(failure?.message ?? String(failure)) })
        }
      },
    )
  }

  const openSettings = () => {
    setConfirmDeleteId(null)
    setLocalUndo(null)
    clearError()
    clearDisabledWatchUndo()
    onClose?.()
    actions?.openSettings?.('events', targetKey || undefined)
  }

  // Last watch in this chat was just disabled: keep a brief compact bar with one-click Undo.
  if (total <= 0 && activeUndo) {
    return h(IslandPod, {
      dotTone: compactUndoError ? 'danger' : null,
      icon: h(WatchIcon),
      label,
      meta: compactUndoError || undefined,
      expandable: false,
      barClassName: 'bt-watch-island-bar',
      barAttrs: {
        role: compactUndoError ? 'alert' : 'status',
        'data-watch-island': '',
        'data-tone': compactUndoError ? 'error' : 'muted',
        'data-watch-undo': activeUndo.id,
        ...(compactUndoError ? { 'data-watch-undo-error': '' } : {}),
      },
      action: h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm bt-island-conn-btn',
        disabled: readOnly || busyId !== null,
        onClick: () => undoDisable(activeUndo),
      }, compactUndoError ? t('Retry') : t('Undo')),
    })
  }

  const totalCount = items.length || total
  const footText = totalCount === 1 ? t('1 watch') : t('{count} watches', { count: totalCount })

  return h(IslandPod, {
    icon: h(WatchIcon),
    label,
    meta,
    open,
    onClick: onToggle,
    barClassName: 'bt-watch-island-bar',
    barAttrs: {
      'data-watch-island': '',
      'data-tone': barTone,
    },
    panel: open
      ? h(IslandPanel, {
          className: 'bt-watch-island-panel',
          footer: h('div', { className: 'bt-watch-island-foot' },
            h('span', { className: 'bt-watch-island-foot-meta' }, footText),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-watch-island-manage', onClick: openSettings }, t('Manage watches'))),
        },
        error ? h('div', { className: 'bt-watch-island-err', role: 'alert' }, error) : null,
        activeUndo
          ? h('div', { className: 'bt-watch-island-undo', role: 'status', 'data-watch-undo': activeUndo.id },
              h('span', { className: 'bt-watch-island-undo-text' }, t('Disabled "{name}"', { name: activeUndo.name })),
              h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                disabled: readOnly || busyId !== null,
                onClick: () => undoDisable(activeUndo),
              }, t('Undo')))
          : null,
        h('ul', { className: 'bt-watch-island-list' },
          items.map((watch) => {
            const busy = busyId === watch.id
            const isPaused = watch.status === 'paused'
            const isError = watch.status === 'error'
            const needsResume = isPaused || isError
            const isConfirming = confirmDeleteId === watch.id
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
                isError ? h('span', { className: 'bt-watch-island-badge', 'data-tone': 'error' }, statusLabel(watch.status)) : null),
              sub ? h('span', { className: 'bt-watch-island-sub' }, sub) : null,
              isPaused && watch.pauseReason
                ? h('span', { className: 'bt-watch-island-reason' }, watch.pauseReason)
                : watch.lastError
                  ? h('span', { className: 'bt-watch-island-reason', 'data-tone': 'error' }, watch.lastError)
                  : null),
            h('span', { className: 'bt-watch-island-acts' },
              needsResume
                ? h('button', {
                    type: 'button',
                    className: 'bt-watch-island-btn',
                    'data-tone': isError ? 'error' : 'warn',
                    disabled: readOnly || busyId !== null,
                    'aria-label': t('Resume watch'),
                    title: t('Resume watch'),
                    onClick: () => resumeWatch(watch),
                  }, h(ResumeIcon))
                : h('button', {
                    type: 'button',
                    className: 'bt-watch-island-btn',
                    disabled: readOnly || busyId !== null,
                    'aria-label': t('Disable watch'),
                    title: t('Disable watch'),
                    onClick: () => disableWatch(watch),
                  }, h(PauseIcon)),
              h('button', {
                type: 'button',
                className: 'bt-watch-island-btn bt-watch-island-del',
                'data-confirm': isConfirming || undefined,
                disabled: readOnly || busyId !== null,
                'aria-label': isConfirming ? t('Click again to delete') : t('Delete watch'),
                title: isConfirming ? undefined : t('Delete watch'),
                onClick: () => deleteWatch(watch),
              }, isConfirming ? t('Delete') : h(TrashIcon))))
          })))
      : null,
  })
}
