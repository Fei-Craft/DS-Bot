import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, SlidersIcon } from '../../../ds-bot/src/client/icons.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { classicListGroups, classicListRow, groupModes, moveClassicRow, orderClassicRows, pruneListPreferences, sortModes } from './classic-list-model.js'

export function ClassicListOptions({ view, change }) {
  const menu = useAnchoredMenu(216, 'left')
  const choose = patch => {
    change(patch)
    menu.close()
    menu.button.current?.focus()
  }
  const options = (field, label, values) => h('div', { role: 'group', 'aria-label': t(label) },
    h('div', { className: 'bt-menu-sub-head' }, t(label)),
    Object.entries(values).map(([value, key]) => h('button', {
      key: value, type: 'button', role: 'menuitemradio',
      'aria-checked': view[field] === value, onClick: () => choose({ [field]: value }),
    }, h('span', { className: 'bt-menu-label' }, t(key)), view[field] === value && h(CheckIcon))))
  return h('div', { className: 'dsb-classic-head bt-set-hint' },
    h('span', null, view.archived ? t('Archived sessions') : t('Sessions')),
    h('button', {
      ref: menu.button, type: 'button', className: 'bt-icon-btn', title: t('List options'),
      'aria-label': t('List options'), 'aria-haspopup': 'menu', 'aria-expanded': menu.isOpen,
      onClick: menu.isOpen ? menu.close : menu.open,
    }, h(SlidersIcon)),
    h(PopoverMenu, { menuRef: menu.menu, place: menu.shownPlace, leaving: menu.leaving, label: t('List options') },
      options('group', 'Group by', groupModes), options('sort', 'Sort by', sortModes),
      h('button', { type: 'button', role: 'menuitemcheckbox', 'aria-checked': view.archived,
        onClick: () => choose({ archived: !view.archived }) },
      h('span', { className: 'bt-menu-label' }, t('Archived only')), view.archived && h(CheckIcon))))
}

export function ClassicList({ sessions, ready, rosterKey, view, change, actions, readOnly, renderSession, empty }) {
  const [snapshot, setArchive] = useState(null)
  const archive = snapshot?.rows
  const [failure, setFailure] = useState('')
  const [revision, setRevision] = useState(0)
  const [restoring, setRestoring] = useState(null)
  const focusAfterMove = useRef(null)
  const restoreInFlight = useRef(false)
  const archiveRequest = useRef(0)
  useLayoutEffect(() => {
    const row = focusAfterMove.current
    if (row && (!row.contains(document.activeElement) || document.activeElement.disabled)) row.querySelector('[data-move]:not(:disabled)')?.focus()
    focusAfterMove.current = null
  }, [view.manual])
  const needsArchive = view.archived || (ready && (view.manual.length > 0 || view.collapsed.length > 0))
  useEffect(() => {
    if (!needsArchive || restoreInFlight.current) return
    const request = ++archiveRequest.current
    setFailure('')
    call('engine-archived-list').then(result => {
      if (request === archiveRequest.current) setArchive({ rosterKey, rows: (result.sessions ?? []).map((row, index) => classicListRow(row.id, row, -index)) })
    }).catch(error => { if (request === archiveRequest.current) setFailure(hostText(error?.message ?? String(error))) })
    return () => { archiveRequest.current++ }
  }, [needsArchive, rosterKey, revision])

  useEffect(() => {
    if (restoreInFlight.current || !ready || !archive || snapshot.rosterKey !== rosterKey || failure) return
    const patch = pruneListPreferences(view, sessions, archive)
    if (patch) change(patch)
  }, [view, sessions, archive, failure, ready, change, rosterKey, snapshot])

  const restore = async id => {
    if (readOnly || restoreInFlight.current) return
    restoreInFlight.current = true
    // A concurrent read could see the gap between unarchiving and a failed adoption's rollback.
    archiveRequest.current++
    setRestoring(id)
    try {
      await call('engine-archived-unarchive', { sessionId: id, requireAgent: true })
      setArchive(current => current && { rosterKey: null, rows: current.rows.filter(row => row.id !== id) })
      await actions.refreshClassicSessions()
    } catch (error) { actions.reportError?.(error, 'agent-restore') }
    finally {
      restoreInFlight.current = false
      setRestoring(null)
      setRevision(value => value + 1)
    }
  }
  if (view.archived && failure) return h('div', { role: 'alert', className: 'bt-hint' }, failure,
    h('button', { type: 'button', className: 'bt-soft', onClick: () => setRevision(value => value + 1) }, t('Retry')))
  if (view.archived && !archive) return h('span', { className: 'bt-hint', role: 'status' }, t('Loading…'))
  const ordered = orderClassicRows(view.archived ? archive : sessions, view)
  const groups = classicListGroups(ordered, view)
  if (!groups.length) return view.archived ? h('span', { className: 'dsb-classic-empty-text' }, t('No archived sessions.')) : empty
  const renderRow = (row, index, rows) => {
    const role = view.sort === 'manual' ? undefined : 'listitem'
    const content = view.archived
      ? h('div', { className: 'dsb-classic-row', role },
        h('span', { className: 'dsb-classic-title', title: row.title }, row.title || t('New session')),
        h('button', { type: 'button', className: 'bt-soft', disabled: readOnly || Boolean(restoring),
          'aria-label': t('Restore') + ' · ' + (row.title || t('New session')), onClick: () => restore(row.id) }, t('Restore')))
      : renderSession(row, role)
    if (view.sort !== 'manual') return h(Fragment, { key: row.id }, content)
    const move = (delta, label, Icon) => h('button', {
      type: 'button', className: 'bt-icon-btn dsb-classic-act', title: t(label),
      'aria-label': t(label) + ' · ' + (row.title || t('New session')), disabled: !rows[index + delta],
      'data-move': '',
      onClick: event => {
        focusAfterMove.current = event.currentTarget.parentElement
        change({ manual: moveClassicRow(view.manual, ordered, row.id, rows[index + delta].id) })
      },
    }, h(Icon))
    return h('div', { key: row.id, className: 'dsb-list-manual', role: 'listitem' }, content,
      move(-1, 'Move up', ChevronUpIcon), move(1, 'Move down', ChevronDownIcon))
  }
  return h('div', { role: 'list', 'aria-label': t('Classic Agent mode') }, groups.map(({ key, name, label, path, rows }) => {
    if (!key) return rows.map(renderRow)
    const expanded = !view.collapsed.includes(key)
    const title = name || t(label)
    return h('div', { key, role: 'listitem' },
      h('button', { type: 'button', className: 'dsb-classic-btn', title: path || title, 'aria-expanded': expanded,
        onClick: () => change({ collapsed: expanded ? [...view.collapsed, key] : view.collapsed.filter(id => id !== key) }) },
      h(expanded ? ChevronDownIcon : ChevronRightIcon), h('span', { className: 'dsb-classic-title' }, title)),
      expanded && h('div', { role: 'list', 'aria-label': title, className: 'dsb-list-children' }, rows.map(renderRow)))
  }))
}
