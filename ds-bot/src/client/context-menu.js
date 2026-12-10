import { createElement as h, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isMuted, toggleMuted } from './notifications.js'
import { inkFill } from './inks.js'
import { isMainOf } from './sources.js'
import { HEADER, currentPart, stripHeader } from './text.js'
import { GearIcon, PinIcon, UnreadIcon, PencilIcon, StarLineIcon, CopyIcon, HideIcon, TrashIcon, DuplicateIcon, FolderIcon, PlusIcon, CheckIcon, PeopleIcon, SignOutIcon, ChevronRightIcon } from './icons.js'
import { BotMark, RoomAvatar } from './mark.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { noHover, stepMenuFocus, useLinger, useViewport, viewBottom } from './motion.js'
import { t } from './i18n.js'

const SECTION_COLORS = ['blue', 'orange', 'green', 'violet', 'rose']
const SUBMENU_EXIT_MS = 120
const SUBMENU_CLOSE_DELAY_MS = 160

const isTouchOnly = () => typeof window !== 'undefined' && noHover()

function menuSize(node, box) {
  return {
    width: (node && Number.isFinite(node.offsetWidth) && node.offsetWidth > 0) ? node.offsetWidth : box.width,
    height: (node && Number.isFinite(node.offsetHeight) && node.offsetHeight > 0) ? node.offsetHeight : box.height,
  }
}

function clampMenuPlace(menu, node) {
  const box = node?.getBoundingClientRect?.()
  if (!box) return null
  const { width, height } = menuSize(node, box)
  return {
    left: Math.max(8, Math.min(menu.x, window.innerWidth - width - 8)),
    top: Math.max(8, Math.min(menu.y, viewBottom() - height - 8)),
  }
}

function createSectionAction(entry, actions) {
  return async () => {
    const sec = await actions.saveSection({ items: [entry.id] })
    if (sec?.id) actions.beginSectionRename(sec.id)
  }
}

function sectionMenuGroup(entry, sections, actions) {
  if (!entry) return []
  if (sections.length > 0) return [{ kind: 'section-submenu' }]
  return [[t('Move to new section…'), PlusIcon, createSectionAction(entry, actions)]]
}

function useSectionSubmenu({ menuRef, mainPlace, entry, sections, actions, leaving, onError }) {
  const hasSections = Boolean(entry) && sections.length > 0
  const [open, setOpen] = useState(false)
  const [scrollTick, setScrollTick] = useState(0)
  const [subPlace, setSubPlace] = useState(null)
  const subRef = useRef(null)
  const subTriggerRef = useRef(null)
  const closeTimerRef = useRef(null)
  const openSourceRef = useRef(null)
  const pendingFocusRef = useRef(false)
  const stateRef = useRef({ open: false, hasSections: false })

  const active = open && !leaving && hasSections
  stateRef.current = { open: active, hasSections }
  const [shown, subLeaving] = useLinger(active, SUBMENU_EXIT_MS)

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  const focusFirstSubItem = () => {
    const first = subRef.current?.querySelector?.('button[role^="menuitem"]:not(:disabled)')
    first?.focus?.()
  }

  const openNow = (source, focusFirst = false) => {
    clearCloseTimer()
    if (!stateRef.current.hasSections) return
    openSourceRef.current = source
    if (focusFirst) {
      if (stateRef.current.open) {
        focusFirstSubItem()
        return
      }
      pendingFocusRef.current = true
    }
    setOpen(true)
  }

  const closeNow = (restoreFocus = false) => {
    clearCloseTimer()
    pendingFocusRef.current = false
    openSourceRef.current = null
    setOpen(false)
    if (restoreFocus) subTriggerRef.current?.focus?.()
  }

  const scheduleClose = () => {
    if (!stateRef.current.open) return
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      openSourceRef.current = null
      setOpen(false)
    }, SUBMENU_CLOSE_DELAY_MS)
  }

  useEscape(() => closeNow(true), active, { priority: ESCAPE_PRIORITY.MENU + 1 })

  useEffect(() => () => clearCloseTimer(), [])

  useEffect(() => {
    if (!active || !pendingFocusRef.current) return
    pendingFocusRef.current = false
    focusFirstSubItem()
  }, [active])

  useEffect(() => {
    const node = menuRef.current
    if (!active || !node || typeof node.addEventListener !== 'function') return undefined
    const onScroll = () => setScrollTick(value => value + 1)
    node.addEventListener('scroll', onScroll, { passive: true })
    return () => node.removeEventListener('scroll', onScroll)
  }, [active, menuRef])

  const tick = useViewport(active)
  useLayoutEffect(() => {
    if (!active || typeof window === 'undefined') return
    const triggerNode = subTriggerRef.current
    const subNode = subRef.current
    const triggerBox = triggerNode?.getBoundingClientRect?.()
    const subBox = subNode?.getBoundingClientRect?.()
    if (!triggerBox || !subBox) return
    const menuNode = menuRef.current
    const menuBox = menuNode?.getBoundingClientRect?.()
    const gap = 4
    const pad = 8
    const hasMenuLayout = Boolean(menuNode && Number.isFinite(menuNode.offsetWidth) && menuNode.offsetWidth > 0)
    const anchorLeft = hasMenuLayout ? mainPlace.left : (menuBox ? menuBox.left : triggerBox.left)
    const anchorRight = hasMenuLayout ? mainPlace.left + menuNode.offsetWidth : (menuBox ? menuBox.right : triggerBox.right)
    const rightStart = anchorRight + gap
    const leftEnd = anchorLeft - gap
    const vw = window.innerWidth
    const vh = viewBottom()
    const { width: subW, height: subH } = menuSize(subNode, subBox)
    let left
    let originX
    if (rightStart + subW <= vw - pad) {
      left = rightStart
      originX = 'left'
    } else if (leftEnd - subW >= pad) {
      left = leftEnd - subW
      originX = 'right'
    } else if (vw - rightStart >= leftEnd) {
      left = Math.max(pad, Math.min(rightStart, vw - subW - pad))
      originX = 'left'
    } else {
      left = Math.max(pad, Math.min(leftEnd - subW, vw - subW - pad))
      originX = 'right'
    }
    const triggerTop = (hasMenuLayout && triggerNode.offsetParent === menuNode && Number.isFinite(triggerNode.offsetTop))
      ? mainPlace.top + triggerNode.offsetTop - (menuNode.scrollTop || 0)
      : triggerBox.top
    const rawTop = triggerTop - 6
    const top = Math.max(pad, Math.min(rawTop, vh - subH - pad))
    const originY = top < rawTop - 16 ? 'bottom' : 'top'
    const origin = `${originY} ${originX}`
    setSubPlace(prev => (
      prev && prev.left === left && prev.top === top && prev['--bt-origin'] === origin
        ? prev
        : { left, top, '--bt-origin': origin }
    ))
  }, [active, tick, mainPlace.left, mainPlace.top, scrollTick, sections.length, menuRef])

  const handlersRef = useRef(null)
  handlersRef.current = {
    handleKeyDown(event) {
      const activeEl = typeof document === 'undefined' ? null : document.activeElement
      if (stateRef.current.open) {
        if (event.key === 'ArrowLeft') {
          event.preventDefault?.()
          event.stopPropagation?.()
          closeNow(true)
          return true
        }
        if (subRef.current && activeEl && subRef.current.contains?.(activeEl)) {
          return stepMenuFocus(subRef.current, event, subTriggerRef.current)
        }
        if (event.key === 'ArrowRight' && activeEl && activeEl === subTriggerRef.current) {
          event.preventDefault?.()
          event.stopPropagation?.()
          focusFirstSubItem()
          return true
        }
        return false
      }
      if (stateRef.current.hasSections && event.key === 'ArrowRight' && activeEl && activeEl === subTriggerRef.current) {
        event.preventDefault?.()
        event.stopPropagation?.()
        openNow('keyboard', true)
        return true
      }
      return false
    },
    onMainFocusMoved() {
      const activeEl = typeof document === 'undefined' ? null : document.activeElement
      if (stateRef.current.open && activeEl !== subTriggerRef.current) closeNow(false)
    },
  }

  const runSubAction = (run) => {
    clearCloseTimer()
    actions.closeMenu()
    void Promise.resolve(run()).catch(onError)
  }

  const currentSection = hasSections && entry?.sectionId
    ? sections.find(sec => sec.id === entry.sectionId)
    : undefined

  const renderTrigger = () => h('button', {
    key: 'section-submenu',
    ref: subTriggerRef,
    type: 'button',
    role: 'menuitem',
    className: 'bt-menu-sub-trigger',
    'aria-haspopup': 'menu',
    'aria-expanded': active,
    onMouseEnter: () => { if (!isTouchOnly()) openNow('hover', false) },
    onMouseLeave: () => { if (!isTouchOnly()) scheduleClose() },
    onClick: () => {
      clearCloseTimer()
      if (!stateRef.current.open) openNow('click', false)
      else if (openSourceRef.current === 'hover') openSourceRef.current = 'click'
      else closeNow(false)
    },
    onKeyDown: (event) => {
      if (event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault?.()
        event.stopPropagation?.()
        openNow('keyboard', true)
      } else if (event.key === 'ArrowLeft' && stateRef.current.open) {
        event.preventDefault?.()
        event.stopPropagation?.()
        closeNow(true)
      }
    },
  },
  h(FolderIcon),
  h('span', { className: 'bt-menu-label' }, t('Move to section')),
  currentSection ? h('span', { className: 'bt-menu-hint' }, currentSection.name) : null,
  h('span', { className: 'bt-menu-chev', 'aria-hidden': true }, h(ChevronRightIcon)))

  const renderSubmenu = () => {
    if (!shown || !hasSections) return null
    return h('div', {
      ref: subRef,
      className: 'bt-menu bt-submenu',
      role: 'menu',
      'aria-label': t('Move to section'),
      style: subPlace ?? { left: 0, top: 0 },
      'data-leaving': subLeaving || undefined,
      onMouseEnter: () => { if (!isTouchOnly()) clearCloseTimer() },
      onMouseLeave: () => { if (!isTouchOnly()) scheduleClose() },
      onKeyDown: (event) => {
        if (event.defaultPrevented) return
        if (event.key === 'ArrowLeft' || event.key === 'Escape') {
          event.preventDefault?.()
          event.stopPropagation?.()
          closeNow(true)
        }
      },
    },
    sections.map(sec => h('button', {
      key: sec.id,
      type: 'button',
      role: 'menuitem',
      onClick: () => runSubAction(() => actions.setFlags(entry.id, { sectionId: entry.sectionId === sec.id ? null : sec.id })),
    },
    h(FolderIcon),
    h('span', { className: 'bt-menu-label' }, sec.name),
    entry.sectionId === sec.id ? h('span', { className: 'bt-menu-check' }, h(CheckIcon)) : null)),
    h('div', { className: 'bt-menu-sep', role: 'separator' }),
    entry.sectionId ? h('button', {
      key: 'remove-from-section',
      type: 'button',
      role: 'menuitem',
      onClick: () => runSubAction(() => actions.setFlags(entry.id, { sectionId: null })),
    }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Remove from section'))) : null,
    h('button', {
      key: 'move-to-new-section',
      type: 'button',
      role: 'menuitem',
      onClick: () => runSubAction(createSectionAction(entry, actions)),
    }, h(PlusIcon), h('span', { className: 'bt-menu-label' }, t('Move to new section…'))))
  }

  return {
    close: () => closeNow(false),
    handleKeyDown: event => handlersRef.current.handleKeyDown(event),
    onMainFocusMoved: () => handlersRef.current.onMainFocusMoved(),
    onOtherItemEnter: () => { if (!isTouchOnly()) scheduleClose() },
    renderTrigger,
    renderSubmenu,
  }
}

const useNullWork = () => 'null'
const useNullSessions = () => null

function transcriptOf(list, id, name, hiddenTurns = []) {
  const outline = list?.projectionsBySession?.[id]?.values?.turnOutline ?? list?.byId?.[id]?.projectionValues?.turnOutline
  if (!Array.isArray(outline)) return ''
  const lines = []
  for (const entry of outline) {
    if (hiddenTurns.includes(entry.turn)) continue
    if (entry.prompt && !HEADER.test(entry.prompt)) lines.push(`**${t('You')}:** ${entry.prompt.trim()}`)
    if (entry.response) lines.push(`**${name}:** ${stripHeader(entry.response).trim()}`)
  }
  return lines.join('\n\n')
}

export function ContextMenu({ menu, roster, actions, useWork, useSessions, leaving = false }) {
  useEscape(() => actions.closeMenu(), !leaving, { priority: ESCAPE_PRIORITY.MENU })
  const ref = useRef(null)
  const trigger = useRef(typeof document === 'undefined' ? null : document.activeElement)
  const [armedDelete, setArmedDelete] = useState(false)
  const [place, setPlace] = useState({ left: menu.x, top: menu.y })
  const tick = useViewport()
  useLayoutEffect(() => {
    const next = clampMenuPlace(menu, ref.current)
    if (next) setPlace(next)
  }, [menu.x, menu.y, tick])
  const isSpecial = menu.kind === 'agent' || menu.kind === 'agent-session' || menu.kind === 'section' || menu.kind === 'section-add'
  const bot = isSpecial ? undefined : roster.byId[menu.id]
  const room = isSpecial ? undefined : roster.roomsById[menu.id]
  const entry = bot ?? room
  const isTile = roster.mainBotId === menu.id
  const sections = roster.sections ?? []
  const submenu = useSectionSubmenu({
    menuRef: ref,
    mainPlace: place,
    entry: isTile ? null : entry,
    sections,
    actions,
    leaving,
    onError: error => actions.reportError(error, 'menu'),
  })
  useEffect(() => {
    const onDown = (event) => { if (!(event.target instanceof Element) || !event.target.closest('.bt-menu')) actions.closeMenu() }
    const onKey = (event) => {
      if (submenu.handleKeyDown(event)) return
      if (stepMenuFocus(ref.current, event, trigger.current)) submenu.onMainFocusMoved()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey, true) }
  }, [])
  // Only a Bot that is waiting on a hand-off offers to give one up. Keep hook order unconditional.
  const useReadWork = useWork ?? useNullWork
  const waitsRaw = useReadWork(work => JSON.stringify(bot ? (work.waiting?.[bot.id] ?? null) : null))
  const waits = useMemo(() => JSON.parse(waitsRaw), [waitsRaw])
  const sessionsRef = useRef(null)
  const useReadSessions = useSessions ?? useNullSessions
  useReadSessions((list) => { sessionsRef.current = list; return null })
  if (menu.kind === 'agent' || menu.kind === 'agent-session') return h(AgentMenu, { menu, roster, actions, leaving })
  if (menu.kind === 'section' || menu.kind === 'section-add') return h(SectionMenu, { menu, roster, actions, leaving })
  if (entry === undefined) return null
  const isMainBot = isMainOf(roster, menu.id)
  const mainCount = (roster.mainBotIds ?? []).length
  const isPrivate = bot?.private === true
  const deleteLabel = armedDelete
    ? t('Click again to delete')
    : (room ? t('Delete group') : t('Delete'))
  const groups = [
    [
      isTile ? null : [entry.pinned ? t('Unpin') : t('Pin'), PinIcon, () => actions.setFlags(menu.id, { pinned: !entry.pinned })],
      [t('Mark as Unread'), UnreadIcon, () => actions.markUnread(menu.id)],
      [isMuted(entry.id) ? t('Unmute notifications') : t('Mute notifications'), UnreadIcon, () => toggleMuted(entry.id)],
    ],
    isTile ? [] : sectionMenuGroup(entry, sections, actions),
    [
      bot ? [t('Rename Bot'), PencilIcon, () => actions.renameBot(bot.id)] : null,
      bot ? [t('Edit Bot'), GearIcon, () => actions.openSettings('bots', bot.id)] : null,
      room ? [t('Group settings'), GearIcon, () => actions.openSettings('groups', room.id)] : null,
      room ? [t('Rename group'), PencilIcon, () => actions.renameBot(room.id)] : null,
      bot && !isPrivate ? [t('Duplicate'), DuplicateIcon, async () => { const copy = await actions.duplicateBot(bot.id); actions.openSession(copy.id) }] : null,
      bot && !isMainBot && !isPrivate ? [t('Make Main Bot'), StarLineIcon, () => actions.setMain(bot.id, true)] : null,
      bot && isMainBot && mainCount > 1 ? [t('Remove Main Bot role'), StarLineIcon, () => actions.setMain(bot.id, false)] : null,
    ],
    [
      [t('Copy conversation as Markdown'), CopyIcon, () => {
        const part = bot ? currentPart(bot) : menu.id
        const transcript = transcriptOf(sessionsRef.current, part, bot?.name ?? room?.name ?? t('Bot'), roster.exchangeTurns?.[part])
        if (transcript) return navigator.clipboard?.writeText(transcript)
      }],
      [t('Copy conversation ID'), CopyIcon, () => navigator.clipboard?.writeText(bot ? currentPart(bot) : menu.id)],
    ],
    bot ? (waits?.waits ?? []).map(item => [t('Give up waiting for {name}', { name: item.name ?? t('a Bot') }), SignOutIcon, () => actions.abandonWork(item.id)]) : [],
    [
      isMainBot ? null : [t('Hide from sidebar'), HideIcon, () => actions.setFlags(menu.id, { hidden: true })],
      isMainBot ? null : [deleteLabel, TrashIcon, () => (bot ? actions.deleteBot(bot.id) : actions.deleteRoom(menu.id)), true, false, true],
    ],
  ].map(group => group.filter(Boolean)).filter(group => group.length > 0)
  return h(Fragment, null,
    h('div', { ref, className: 'bt-menu', role: 'menu', 'aria-label': t('{name} actions', { name: bot?.name ?? room.name }), style: place, 'data-leaving': leaving || undefined },
      groups.map((group, index) => h(Fragment, { key: index },
        index > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
        group.map(item => {
          if (!Array.isArray(item) && item.kind === 'section-submenu') return submenu.renderTrigger()
          const [label, Icon, run, danger, checked, confirm] = item
          return h('button', {
            key: confirm ? 'delete' : label, type: 'button', role: 'menuitem', className: danger ? 'bt-danger' : undefined,
            'data-confirm': confirm && armedDelete ? '' : undefined,
            onMouseEnter: submenu.onOtherItemEnter,
            onClick: () => {
              if (confirm && !armedDelete) { submenu.close(); setArmedDelete(true); return }
              actions.closeMenu()
              void Promise.resolve(run()).catch(error => actions.reportError(error, 'menu'))
            },
          }, h(Icon), h('span', { className: 'bt-menu-label' }, label), checked ? h('span', { className: 'bt-menu-check' }, h(CheckIcon)) : null)
        })))),
    submenu.renderSubmenu())
}

function SectionMenu({ menu, roster, actions, leaving }) {
  const ref = useRef(null)
  const trigger = useRef(typeof document === 'undefined' ? null : document.activeElement)
  useEffect(() => {
    const onKey = (event) => { stepMenuFocus(ref.current, event, trigger.current) }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  const [place, setPlace] = useState({ left: menu.x, top: menu.y })
  const tick = useViewport()
  useLayoutEffect(() => {
    const next = clampMenuPlace(menu, ref.current)
    if (next) setPlace(next)
  }, [menu.x, menu.y, tick])
  const sections = roster.sections ?? []
  const index = sections.findIndex(sec => sec.id === menu.id)
  const sec = sections[index]
  if (sec === undefined) return null
  if (menu.kind === 'section-add') {
    const candidates = [
      ...roster.bots.filter(bot => bot.id !== roster.mainBotId && !bot.hidden).map(bot => ({ kind: 'bot', item: bot })),
      ...roster.rooms.filter(room => !room.hidden).map(room => ({ kind: 'room', item: room })),
    ]
    return h('div', { ref, className: 'bt-menu bt-sec-add-menu', role: 'menu', 'aria-label': t('Add to {name}', { name: sec.name }), style: place, 'data-leaving': leaving || undefined },
      h('button', {
        type: 'button', role: 'menuitem',
        onClick: () => { actions.closeMenu(); actions.openNewChat('create', sec.id) },
      }, h(PlusIcon), h('span', { className: 'bt-menu-label' }, t('Create new Bot'))),
      h('button', {
        type: 'button', role: 'menuitem',
        onClick: () => { actions.closeMenu(); actions.openNewChat('group', sec.id) },
      }, h(PeopleIcon), h('span', { className: 'bt-menu-label' }, t('Create group chat'))),
      candidates.length > 0 ? h(Fragment, null,
        h('div', { className: 'bt-menu-sep', role: 'separator' }),
        h('div', { className: 'bt-menu-sub-head' }, t('Add existing')),
        h('div', { className: 'bt-sec-add-list' },
          candidates.map(({ kind, item }) => {
            const inside = item.sectionId === sec.id
            const otherSec = item.sectionId && !inside ? sections.find(s => s.id === item.sectionId)?.name : undefined
            return h('button', {
              key: item.id, type: 'button', role: 'menuitem',
              onClick: () => {
                actions.closeMenu()
                void Promise.resolve(actions.setFlags(item.id, { sectionId: inside ? null : sec.id })).catch(error => actions.reportError(error, 'menu'))
              },
            },
            kind === 'room' ? h(RoomAvatar, { room: item, roster, size: 18 }) : h(BotMark, { bot: item, size: 18 }),
            h('span', { className: 'bt-menu-label' }, item.name),
            inside ? h('span', { className: 'bt-menu-check' }, h(CheckIcon)) : otherSec ? h('span', { className: 'bt-menu-hint' }, otherSec) : null)
          }))) : null)
  }
  const move = (delta) => {
    const next = sections.map(entry => entry.id)
    const target = index + delta
    if (target < 0 || target >= next.length) return
    const [picked] = next.splice(index, 1)
    next.splice(target, 0, picked)
    void Promise.resolve(actions.reorderSections(next)).catch(error => actions.reportError(error, 'menu'))
  }
  return h('div', { ref, className: 'bt-menu', role: 'menu', 'aria-label': t('{name} actions', { name: sec.name }), style: place, 'data-leaving': leaving || undefined },
    h('button', {
      type: 'button', role: 'menuitem',
      onClick: () => { actions.closeMenu(); actions.beginSectionRename(sec.id) },
    }, h(PencilIcon), h('span', { className: 'bt-menu-label' }, t('Rename section'))),
    h('button', {
      type: 'button', role: 'menuitem',
      onClick: () => { actions.closeMenu(); actions.openNewChat('create', sec.id) },
    }, h(PlusIcon), h('span', { className: 'bt-menu-label' }, t('Create new Bot'))),
    h('div', { className: 'bt-menu-sep', role: 'separator' }),
    h('div', { className: 'bt-menu-sub-head' }, t('Section color')),
    h('div', { className: 'bt-menu-colors' },
      h('button', {
        type: 'button', className: 'bt-menu-color-dot', 'aria-label': t('None'), title: t('None'), 'aria-pressed': !sec.color,
        style: { background: 'var(--bt-hover)' },
        onClick: () => { actions.closeMenu(); void Promise.resolve(actions.saveSection({ id: sec.id, color: null })).catch(error => actions.reportError(error, 'menu')) },
      }),
      SECTION_COLORS.map(color => h('button', {
        key: color, type: 'button', className: 'bt-menu-color-dot', 'aria-label': t(color[0].toUpperCase() + color.slice(1)), title: t(color[0].toUpperCase() + color.slice(1)), 'aria-pressed': sec.color === color,
        style: { background: inkFill(color) },
        onClick: () => { actions.closeMenu(); void Promise.resolve(actions.saveSection({ id: sec.id, color })).catch(error => actions.reportError(error, 'menu')) },
      }))),
    index > 0 ? h('button', { type: 'button', role: 'menuitem', onClick: () => { actions.closeMenu(); move(-1) } }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Move section up'))) : null,
    index < sections.length - 1 ? h('button', { type: 'button', role: 'menuitem', onClick: () => { actions.closeMenu(); move(1) } }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Move section down'))) : null,
    h('div', { className: 'bt-menu-sep', role: 'separator' }),
    h('button', {
      type: 'button', role: 'menuitem', className: 'bt-danger',
      onClick: () => { actions.closeMenu(); void Promise.resolve(actions.deleteSection(sec.id)).catch(error => actions.reportError(error, 'menu')) },
    }, h(TrashIcon), h('span', { className: 'bt-menu-label' }, t('Ungroup section'))))
}

// Menus for the DSH Agent row and its Sessions; none of the Bot entries apply.
function AgentMenu({ menu, roster, actions, leaving }) {
  const ref = useRef(null)
  const trigger = useRef(typeof document === 'undefined' ? null : document.activeElement)
  const [place, setPlace] = useState({ left: menu.x, top: menu.y })
  const tick = useViewport()
  useLayoutEffect(() => {
    const next = clampMenuPlace(menu, ref.current)
    if (next) setPlace(next)
  }, [menu.x, menu.y, tick])
  const agent = roster.agentsById[menu.kind === 'agent' ? menu.id : menu.agentId]
  const sections = roster.sections ?? []
  const submenu = useSectionSubmenu({
    menuRef: ref,
    mainPlace: place,
    entry: menu.kind === 'agent' ? agent : null,
    sections,
    actions,
    leaving,
    onError: error => console.warn('[ds-bot]', error),
  })
  useEffect(() => {
    const onKey = (event) => {
      if (submenu.handleKeyDown(event)) return
      if (stepMenuFocus(ref.current, event, trigger.current)) submenu.onMainFocusMoved()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  if (agent === undefined) return null
  const groups = menu.kind === 'agent'
    ? [
        [
          [agent.pinned ? t('Unpin') : t('Pin'), PinIcon, () => actions.setFlags(agent.id, { pinned: !agent.pinned })],
        ],
        sectionMenuGroup(agent, sections, actions),
        [
          [t('Remove DSH Agent'), TrashIcon, () => actions.removeAgent(agent.id), true],
        ],
      ].filter(group => group.length > 0)
    : [
        [
          [t('Rename'), PencilIcon, () => actions.beginAgentRename(menu.id)],
          typeof actions.forkSession === 'function'
            ? [t('Fork session'), DuplicateIcon, () => actions.forkSession(menu.id)]
            : null,
        ].filter(Boolean),
        [
          [t('Archive'), TrashIcon, () => actions.archiveAgentSession(agent.id, menu.id), true],
        ],
      ]
  return h(Fragment, null,
    h('div', { ref, className: 'bt-menu', role: 'menu', 'aria-label': menu.kind === 'agent' ? 'DSH Agent' : t('Session actions'), style: place, 'data-leaving': leaving || undefined },
      groups.map((group, index) => h(Fragment, { key: index },
        index > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
        group.map(item => {
          if (!Array.isArray(item) && item.kind === 'section-submenu') return submenu.renderTrigger()
          const [label, Icon, run, danger, checked] = item
          return h('button', {
            key: label, type: 'button', role: 'menuitem', className: danger ? 'bt-danger' : undefined,
            onMouseEnter: submenu.onOtherItemEnter,
            onClick: () => { actions.closeMenu(); void Promise.resolve(run()).catch(error => console.warn('[ds-bot]', error)) },
          }, h(Icon), h('span', { className: 'bt-menu-label' }, label), checked ? h('span', { className: 'bt-menu-check' }, h(CheckIcon)) : null)
        })))),
    submenu.renderSubmenu())
}
