// One bar above a group's messages: who is working, what each is doing, and how long
// it has been at it. Both shells render this same component; only the element it
// portals into and the room it leaves for the header differ.
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { BotMark } from './mark.js'
import { Elapsed } from './cells.js'
import { CloseIcon } from './icons.js'
import { CHIP_LIMIT, activityText, chipsOf, visibleChips } from './activity-phrase.js'
import { fetchRoomThinking, useRoomProgress, wakeRoomProgress } from './room-progress-store.js'
import { t } from './i18n.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'

// The bar lives between the header and the transcript, outside the scroller, so it
// stays put while messages move. The shell's own header is the only anchor both
// surfaces share: the scroll container is a sibling of it in each.
function useBarHost(active, sessionId) {
  const [host, setHost] = useState(null)
  useEffect(() => {
    if (!active) { setHost(null); return undefined }
    let frame = 0
    let tries = 0
    let made = null
    let main = null
    const make = () => {
      const scroller = document.querySelector('[data-bt-scroll]')
      const parent = scroller?.parentElement
      if (parent == null) return false
      made = document.createElement('div')
      made.className = 'bt-actbar-host'
      parent.insertBefore(made, scroller)
      // The desktop shell's transcript keeps room for its floating header. With the
      // bar in flow above it that room is wasted, so the mounted bar marks the view
      // and one CSS rule drops the padding. An attribute, not `:has()`: the latter
      // re-walks everything under `.dsb-main` on every streamed frame.
      main = made.closest('.dsb-main')
      main?.setAttribute('data-bt-actbar', '')
      setHost(made)
      return true
    }
    const drop = () => {
      main?.removeAttribute('data-bt-actbar')
      made?.remove()
      made = null
      main = null
    }
    const find = () => {
      if (make()) return
      if (tries < 240) { tries += 1; frame = requestAnimationFrame(find) }
    }
    find()
    // A part switch rebuilds the transcript and the host goes with it; the bar would
    // keep portalling into a detached node and vanish. Put it back above the new
    // scroller — once a second, only while the bar is up, and only when the host the
    // component holds is no longer in the document.
    const watch = setInterval(() => { if (made !== null && !made.isConnected) { drop(); tries = 0; find() } }, 1000)
    return () => {
      clearInterval(watch)
      cancelAnimationFrame(frame)
      drop()
      setHost(null)
    }
  }, [active, sessionId])
  return host
}

// The panel drops from the chip that opened it, the way a popover grows out of its
// trigger. It is inset 16px on each side of the bar, so its x=0 sits 16px in from the
// bar's left edge; the chip's centre moves in by that much too. Falls back to the
// middle when the chip has no layout box (measured before the first paint).
// The length must come first: `transform-origin: top 103px` is invalid CSS and the
// browser drops it, so the panel would scale from its own centre instead (measured
// with CSS.supports, Chrome: false for `top 103px`, true for `103px top`).
function originOf(el) {
  const bar = el?.closest?.('.bt-actbar')
  if (bar == null || typeof el.getBoundingClientRect !== 'function') return 'top center'
  const chip = el.getBoundingClientRect()
  const base = bar.getBoundingClientRect()
  const width = Math.max(0, base.width - 32)
  const x = chip.left - base.left + chip.width / 2 - 16
  return `${Math.round(Math.min(Math.max(x, 0), width))}px top`
}

function Chip({ chip, open, onOpen }) {
  const text = activityText(chip.activity)
  const children = [
    h(BotMark, { key: 'mark', bot: chip.bot, size: 16 }),
    h('span', { key: 'name', className: 'bt-actbar-name' }, chip.bot.name),
    text === '' ? null : h('span', { key: 'doing', className: 'bt-actbar-doing' }, text),
    chip.since > 0 ? h(Elapsed, { key: 'time', at: chip.since, className: 'bt-actbar-time' }) : null,
  ]
  // Always a button. A member running a long tool often has no reasoning text at
  // that moment, and that is exactly when someone wants to open the panel; the
  // panel has a fallback for the empty case instead of the chip going dead.
  return h('button', {
    key: chip.botId,
    type: 'button',
    className: 'bt-actbar-chip',
    'data-open': open || undefined,
    'aria-expanded': open,
    title: chip.thinking === '' ? text : chip.thinking,
    onClick: event => onOpen(chip, event.currentTarget),
  }, children)
}

export function GroupActivityBar({ room, sessionId, roster, actions, useRoster, useUi, away }) {
  const progress = useRoomProgress(actions, room.id)
  const chips = progress.ok ? chipsOf(progress.entries, roster) : []
  // The details view replaces the chat on DSH and covers it with a drawer on the
  // desktop; neither keeps the bar. `away` alone misses the desktop drawer.
  const details = useUi?.(state => Boolean(state.details)) ?? false
  const covered = away === true || details
  const host = useBarHost(!covered && chips.length > 0, sessionId)
  const [expanded, setExpanded] = useState(false)
  const [panel, setPanel] = useState(null)
  // Answers to an earlier open must not open a panel the user already closed or
  // replaced; each open carries a token and only the newest one may land.
  const pending = useRef(null)
  const closePanel = useCallback(() => { pending.current = null; setPanel(null) }, [])
  // A message landing in the group is a reason to look again now, not in 5 s.
  const seq = useRoster?.(state => state.roomsById?.[room.id]?.seq)
  useEffect(() => {
    if (seq !== undefined) wakeRoomProgress(room.id)
  }, [seq, room.id])
  useEffect(() => () => { pending.current = null }, [])
  useEffect(() => {
    if (chips.length === 0) { setExpanded(false); closePanel() }
  }, [chips.length, closePanel])
  // With two members working at once, the one who stops would leave its panel
  // hanging over the next member's chip. A member still working whose reasoning
  // emptied keeps its panel: the fallback inside says what it is doing.
  useEffect(() => {
    if (panel === null) return
    if (!chips.some(item => item.botId === panel.id)) closePanel()
  }, [chips, panel, closePanel])
  // Escape goes through the shared layer stack: a menu or dialog opened on top of the
  // panel takes the key first, instead of the panel and the menu both closing.
  useEscape(closePanel, panel !== null, { priority: ESCAPE_PRIORITY.MENU })
  // The panel belongs to the chat: leaving it for the details view, or away, closes it
  // rather than keeping a card over a transcript that is no longer on screen.
  useEffect(() => {
    if (covered) closePanel()
  }, [covered, closePanel])

  const open = useCallback((chip, el) => {
    if (panel?.id === chip.botId) { closePanel(); return }
    const token = {}
    const origin = originOf(el)
    pending.current = token
    // Ask even when the chip has no summary: the summary is one clipped line from a
    // snapshot that can be a poll behind, so an empty one does not mean the host has
    // nothing newer. The answer decides the body, not whether the panel opens.
    void fetchRoomThinking(actions, room.id, chip.botId).then(text => {
      if (pending.current !== token) return
      pending.current = null
      setPanel({ id: chip.botId, text, origin })
    })
  }, [actions, room.id, panel, closePanel])

  if (covered || chips.length === 0 || host === null) return null
  const { shown, hidden } = visibleChips(chips, expanded)
  // The body is the reasoning the host handed back; the meta line under it is the
  // member's current task and how long it has been at it. With no reasoning, that
  // meta line is the whole body — never an empty shell or a "nothing here" note.
  const panelChip = panel === null ? undefined : chips.find(item => item.botId === panel.id)
  const panelName = panelChip?.bot?.name ?? ''
  const panelDoing = panelChip === undefined ? '' : activityText(panelChip.activity)
  const panelText = panel?.text ?? ''
  const panelTitle = panelText === '' ? panelName : t('{name} is thinking', { name: panelName })
  const label = t('{count} at work', { count: chips.length })
  return createPortal(h('div', { className: 'bt-actbar', role: 'region', 'aria-label': label },
    // The summary is the only thing announced, and it is stable while the bar redraws
    // its seconds; the chips are buttons and must not sit inside the live region.
    h('span', { className: 'bt-sr', role: 'status' }, label),
    h('div', { className: 'bt-actbar-row' },
      shown.map(chip => h(Chip, { key: chip.botId, chip, open: panel?.id === chip.botId, onOpen: open })),
      hidden > 0
        ? h('button', { type: 'button', className: 'bt-actbar-more', onClick: () => setExpanded(true) }, label)
        : expanded && chips.length > CHIP_LIMIT
          ? h('button', { type: 'button', className: 'bt-actbar-more', onClick: () => setExpanded(false) }, t('Show less'))
          : null),
    panelChip === undefined ? null : h('div', { className: 'bt-actbar-panel', role: 'region', 'aria-label': panelTitle, style: { '--bt-origin': panel.origin } },
      h('div', { className: 'bt-actbar-panel-head' },
        h('span', null, panelTitle),
        h('button', { type: 'button', className: 'bt-actbar-panel-x', 'aria-label': t('Close'), title: t('Close'), onClick: closePanel }, h(CloseIcon))),
      panelText === '' ? null : h('div', { className: 'bt-actbar-panel-text' }, panelText),
      panelDoing === '' && !(panelChip.since > 0) ? null : h('div', { className: 'bt-actbar-panel-meta' },
        panelDoing === '' ? null : h('span', { key: 'doing' }, panelDoing),
        panelChip.since > 0 ? h(Elapsed, { key: 'time', at: panelChip.since, className: 'bt-actbar-panel-time', dot: false }) : null))), host)
}
