import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { hostText, t } from './i18n.js'
import { ArchiveIcon, ChevronLeftIcon, ChevronRightIcon, PlusIcon } from './icons.js'
import { reducedMotion, SPRING_SLIDE } from './motion.js'
import { useEscape } from './overlay-hooks.js'

// dsh-session-manager exposes a single-use preview token to authenticated clients.
async function sessionManager(path, options) {
  const response = await fetch(`session-manager/api/${path}`, { credentials: 'same-origin', ...options })
  const reply = await response.json().catch(() => null)
  if (!response.ok || reply?.ok !== true) {
    throw new Error(reply?.error ? hostText(reply.error) : t('Could not delete the archived session.'))
  }
  return reply.result
}

function previewDeletion(sessionId, signal) {
  return sessionManager(`delete-preview?${new URLSearchParams({ sessionId })}`, { signal })
    .then(preview => {
      if (typeof preview?.previewToken !== 'string' || preview.previewToken === '') throw new Error(t('Could not delete the archived session.'))
      return preview
    })
}

export function useArchivedSessionDeletion(sessionId) {
  const [checked, setChecked] = useState(null)
  useEffect(() => {
    if (sessionId === undefined) return undefined
    const request = new AbortController()
    void previewDeletion(sessionId, request.signal).then(() => {
      if (!request.signal.aborted) setChecked(sessionId)
    }).catch(() => {
      if (!request.signal.aborted) setChecked(null)
    })
    return () => request.abort()
  }, [sessionId])
  return sessionId !== undefined && checked === sessionId
}

export function SessionListPage({ depth, enabled = true, fill = false, children }) {
  const page = useRef(null)
  const previous = useRef(depth)
  useLayoutEffect(() => {
    const direction = Math.sign(depth - previous.current)
    previous.current = depth
    const element = page.current
    if (!direction || !enabled || reducedMotion() || !element?.animate) return
    const slide = element.animate([{ translate: `${direction * 14}px` }, { translate: 'none' }], SPRING_SLIDE)
    const fade = element.animate([{ opacity: 0.45 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' })
    return () => { slide.cancel(); fade.cancel() }
  }, [depth, enabled])
  return h('div', { ref: page, className: 'bt-session-list-page', 'data-fill': fill || undefined }, children)
}

export function SessionListBack({ onBack }) {
  const back = useRef(null)
  useEffect(() => { back.current?.focus({ preventScroll: true }) }, [])
  const label = t('Back')
  return h('button', {
    ref: back, type: 'button', className: 'bt-round bt-session-list-back', 'aria-label': label, title: label, onClick: onBack,
  }, h(ChevronLeftIcon))
}

export function SessionListActions({ onBack, onNew, readOnly }) {
  const label = t('New session')
  return h('div', { className: 'bt-session-list-actions' },
    h(SessionListBack, { onBack }),
    onNew ? h('button', {
      type: 'button', className: 'bt-round bt-session-list-new', disabled: Boolean(readOnly),
      'aria-label': label, title: label, onClick: onNew,
    }, h(PlusIcon)) : null)
}

export function SessionListArchive({ onOpen }) {
  return h('button', { type: 'button', className: 'bt-agent-sub-row bt-session-list-archive', onClick: onOpen },
    h(ArchiveIcon), h('span', { className: 'bt-agent-sub-title' }, t('Archived sessions')), h(ChevronRightIcon))
}

export function ArchivedSessionActions({ id, title, readOnly, disabled, canDelete, onRestore, onDeleted, onError }) {
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState(null)
  const dialog = useRef(null)
  const deleteButton = useRef(null)
  const wasOpen = useRef(false)
  useEffect(() => {
    if (preview === null) {
      if (wasOpen.current) deleteButton.current?.focus({ preventScroll: true })
      wasOpen.current = false
      return
    }
    wasOpen.current = true
    if (dialog.current && !dialog.current.open) dialog.current.showModal()
  }, [preview])

  useEscape(() => { if (!busy) setPreview(null) }, preview !== null, { priority: 30 })
  if (readOnly) return null
  const confirm = async () => {
    setBusy(true)
    try {
      const archive = await call('engine-archived-list')
      if (!archive?.sessions?.some(session => session.id === id)) throw new Error(t('This session is no longer archived.'))
      const result = await sessionManager('delete', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: id, previewToken: preview.previewToken }),
      })
      await onDeleted?.()
      if (Array.isArray(result?.warnings) && result.warnings.length > 0) onError(new Error(result.warnings.map(hostText).join('\n')))
    } catch (error) {
      onError(error)
    } finally {
      setPreview(null)
      setBusy(false)
    }
  }
  const prepare = async () => {
    setBusy(true)
    try { setPreview(await previewDeletion(id)) } catch (error) { onError(error) } finally { setBusy(false) }
  }
  return h(Fragment, null,
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || busy || preview !== null, onClick: onRestore }, t('Restore')),
    canDelete ? h('button', { ref: deleteButton, type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || busy, onClick: prepare }, t('Delete')) : null,
    preview !== null ? h('dialog', {
      ref: dialog, className: 'bt-session-delete-dialog', 'aria-modal': true, 'aria-label': t('Delete archived session?'),
      onCancel: event => { event.preventDefault(); if (!busy) setPreview(null) },
    },
    h('div', { className: 'bt-session-delete-title' }, t('Delete archived session?')),
    h('p', null, t('Permanently delete “{name}” from DS Bot?', { name: title })),
    preview.subagentCount > 0 ? h('p', null, t('This also deletes {count} subagent sessions.', { count: preview.subagentCount })) : null,
    h('div', { className: 'bt-session-delete-buttons' },
      h('button', { type: 'button', className: 'bt-soft', autoFocus: true, disabled: busy, onClick: () => setPreview(null) }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-session-delete-action', disabled: busy || disabled, onClick: confirm }, t('Delete permanently')))) : null)
}

export function ArchivedSessionList({ agent, readOnly, actions }) {
  const archived = Object.entries(agent.archived ?? {})
  const canDelete = useArchivedSessionDeletion(readOnly ? undefined : archived[0]?.[0])
  if (archived.length === 0) return h('div', { className: 'bt-hint' }, t('No archived sessions.'))
  return archived.map(([id, label]) => {
    const title = label || t('New session')
    const report = error => actions.reportError?.(error, 'agent-archive')
    return h('div', { key: id, className: 'bt-agent-sub-row bt-archived-session' },
      h('span', { className: 'bt-agent-sub-title', title }, title),
      h(ArchivedSessionActions, {
        id, title, readOnly, canDelete,
        onRestore: () => { void actions.restoreAgentSession(agent.id, id).catch(report) },
        onDeleted: actions.refreshArchivedSessions,
        onError: report,
      }))
  })
}
