// One bar above a group's messages: who is working, what each is doing, and how long
// it has been at it. Both shells render this same component; only the element it
// portals into and the room it leaves for the header differ.
import { createElement as h, useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { BotMark } from './mark.js'
import { Elapsed } from './cells.js'
import { CloseIcon } from './icons.js'
import { CHIP_LIMIT, activityText, chipsOf, visibleChips } from './activity-phrase.js'
import { fetchRoomThinking, useRoomProgress, wakeRoomProgress } from './room-progress-store.js'
import { t } from './i18n.js'

// The bar lives between the header and the transcript, outside the scroller, so it
// stays put while messages move. The shell's own header is the only anchor both
// surfaces share: the scroll container is a sibling of it in each.
function useBarHost(active) {
  const [host, setHost] = useState(null)
  useEffect(() => {
    if (!active) { setHost(null); return undefined }
    let frame = 0
    let tries = 0
    let made = null
    const find = () => {
      const scroller = document.querySelector('[data-bt-scroll]')
      const parent = scroller?.parentElement
      if (parent != null) {
        made = document.createElement('div')
        made.className = 'bt-actbar-host'
        parent.insertBefore(made, scroller)
        setHost(made)
        return
      }
      if (tries < 240) { tries += 1; frame = requestAnimationFrame(find) }
    }
    find()
    return () => {
      cancelAnimationFrame(frame)
      made?.remove()
      setHost(null)
    }
  }, [active])
  return host
}

function Chip({ chip, open, onOpen }) {
  const text = activityText(chip.activity)
  const children = [
    h(BotMark, { key: 'mark', bot: chip.bot, size: 16 }),
    h('span', { key: 'name', className: 'bt-actbar-name' }, chip.bot.name),
    text === '' ? null : h('span', { key: 'doing', className: 'bt-actbar-doing' }, text),
    chip.since > 0 ? h(Elapsed, { key: 'time', at: chip.since, className: 'bt-actbar-time' }) : null,
  ]
  if (chip.thinking === '') return h('span', { key: chip.botId, className: 'bt-actbar-chip' }, children)
  return h('button', {
    key: chip.botId,
    type: 'button',
    className: 'bt-actbar-chip',
    'data-open': open || undefined,
    'aria-expanded': open,
    title: chip.thinking,
    onClick: () => onOpen(chip),
  }, children)
}

export function GroupActivityBar({ room, roster, actions, useRoster, useUi, away }) {
  const progress = useRoomProgress(actions, room.id)
  const chips = progress.ok ? chipsOf(progress.entries, roster) : []
  // The details view replaces the chat on DSH and covers it with a drawer on the
  // desktop; neither keeps the bar. `away` alone misses the desktop drawer.
  const details = useUi?.(state => Boolean(state.details)) ?? false
  const covered = away === true || details
  const host = useBarHost(!covered && chips.length > 0)
  const [expanded, setExpanded] = useState(false)
  const [panel, setPanel] = useState(null)
  // A message landing in the group is a reason to look again now, not in 5 s.
  const seq = useRoster?.(state => state.roomsById?.[room.id]?.seq)
  useEffect(() => {
    if (seq !== undefined) wakeRoomProgress(room.id)
  }, [seq, room.id])
  useEffect(() => {
    if (chips.length === 0) { setExpanded(false); setPanel(null) }
  }, [chips.length])

  const open = useCallback((chip) => {
    if (panel?.id === chip.botId) { setPanel(null); return }
    void fetchRoomThinking(actions, room.id, chip.botId).then(text => {
      if (text !== '') setPanel({ id: chip.botId, text })
    })
  }, [actions, room.id, panel])

  if (covered || chips.length === 0 || host === null) return null
  const { shown, hidden } = visibleChips(chips, expanded)
  const panelBot = panel === null ? undefined : roster?.byId?.[panel.id]
  return createPortal(h('div', { className: 'bt-actbar', role: 'status' },
    h('div', { className: 'bt-actbar-row' },
      shown.map(chip => h(Chip, { key: chip.botId, chip, open: panel?.id === chip.botId, onOpen: open })),
      hidden > 0
        ? h('button', { type: 'button', className: 'bt-actbar-more', onClick: () => setExpanded(true) }, t('{count} at work', { count: chips.length }))
        : expanded && chips.length > CHIP_LIMIT
          ? h('button', { type: 'button', className: 'bt-actbar-more', onClick: () => setExpanded(false) }, t('Show less'))
          : null),
    panel === null ? null : h('div', { className: 'bt-actbar-panel', role: 'region' },
      h('div', { className: 'bt-actbar-panel-head' },
        h('span', null, t('{name} is thinking', { name: panelBot?.name ?? '' })),
        h('button', { type: 'button', className: 'bt-actbar-panel-x', 'aria-label': t('Close'), title: t('Close'), onClick: () => setPanel(null) }, h(CloseIcon))),
      h('div', { className: 'bt-actbar-panel-text' }, panel.text))), host)
}
