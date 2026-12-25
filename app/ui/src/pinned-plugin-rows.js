// Lazy chunk: native pinned-plugin rows and the Bot appearance renderer they share
// with UI plugins. Keeping this out of the eager bundle costs nothing for users
// without third-party plugins.
import { Fragment, createElement as h, useMemo } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { PinMarkIcon } from '../../../ds-bot/src/client/icons.js'
import { projectBotRoster, StackedBotAvatar } from './bot-appearance.js'
import {
  MAX_SIDEBAR_PINNED_ENTRIES,
  SIDEBAR_PINNED_SLOT,
  SlotEntryView,
  slots,
  useSlotEntries,
} from './slots.js'

function distinctRows(entries) {
  const seen = new Set()
  return entries.filter(entry => {
    const id = entry.key ?? entry.id ?? entry.order
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

function resolveLabel(entry) {
  const labelSource = entry?.options?.label ?? entry?.meta?.label
  try {
    const value = typeof labelSource === 'function' ? labelSource() : labelSource
    if (value !== undefined && value !== null && String(value).trim() !== '') return String(value)
  } catch {
    // Fall back to the entry id if a third-party label getter throws.
  }
  return entry?.id ?? entry?.key ?? ''
}

function resolveOption(entry, name) {
  const source = entry?.options?.[name] ?? entry?.meta?.[name]
  try {
    const value = typeof source === 'function' ? source() : source
    return value
  } catch {
    return undefined
  }
}

function resolvePinnedBot(roster, entry, rawRoster) {
  const own = (object, key) => Boolean(object && typeof object === 'object' && Object.hasOwn(object, key))
  const options = entry?.options
  const meta = entry?.meta
  const hasOptionBot = Boolean(options && typeof options === 'object' && Object.hasOwn(options, 'bot'))
  const hasMetaBot = Boolean(meta && typeof meta === 'object' && Object.hasOwn(meta, 'bot'))
  const explicitBot = hasOptionBot ? options.bot : (hasMetaBot ? meta.bot : undefined)
  if (explicitBot === null || explicitBot === false) return undefined
  if (explicitBot && typeof explicitBot === 'object') return explicitBot
  const explicitId = options?.botId ?? meta?.botId ?? explicitBot
  if (typeof explicitId === 'string' && explicitId !== '' && explicitId !== 'main') {
    let found = typeof rawRoster?.get === 'function' ? rawRoster.get(explicitId) : undefined
    if (!found && typeof roster?.get === 'function') found = roster.get(explicitId)
    if (!found && own(roster?.byId, explicitId)) found = roster.byId[explicitId]
    if (!found) {
      const rawBot = own(rawRoster?.byId, explicitId)
        ? rawRoster.byId[explicitId]
        : rawRoster?.bots?.find?.(bot => bot?.id === explicitId || bot?.sessionId === explicitId || bot?.parts?.includes?.(explicitId))
      const canonicalId = rawBot && typeof rawBot === 'object' ? rawBot.id : rawBot
      if (typeof canonicalId === 'string' && own(roster?.byId, canonicalId)) found = roster.byId[canonicalId]
    }
    return found
  }
  if (roster?.mainBotId && own(roster.byId, roster.mainBotId)) return roster.byId[roster.mainBotId]
  const fallback = roster?.bots?.find(bot => bot?.main) ?? roster?.bots?.[0]
  return fallback && own(roster?.byId, fallback.id) ? fallback : undefined
}

/**
 * Native chat-row frame for a pinned plugin entry. Hosts pass it to pinned slot
 * components as `PinnedRow`; plugins supply the title, preview, icon and Bot.
 */
export function PinnedPluginRow({
  id, label, preview, icon, bot, active = false, wide = true, pinned = true, onSelect, className,
}) {
  const title = typeof label === 'string' && label.trim() !== '' ? label : String(id ?? '')
  const previewText = typeof preview === 'string'
    ? preview.trim()
    : (typeof preview === 'number' ? String(preview) : '')
  const ariaLabel = [title, pinned ? t('Pinned') : '', previewText].filter(Boolean).join(', ')
  return h('button', {
    type: 'button',
    className: `bt-row dsb-pinned-plugin-row${className ? ` ${className}` : ''}`,
    'aria-label': ariaLabel,
    'aria-current': active ? 'page' : undefined,
    'data-plugin-pinned-id': id,
    title: wide ? undefined : [title, previewText].filter(Boolean).join('\n'),
    onClick: event => { if (typeof onSelect === 'function') onSelect(event) },
  },
  h(StackedBotAvatar, { bot, icon, size: wide ? 36 : 44 }),
  wide
    ? h('span', { className: 'bt-row-body' },
      h('span', { className: 'bt-row-name' },
        h('span', { className: 'bt-row-title' }, title),
        pinned ? h('span', { className: 'bt-pin', 'aria-hidden': true }, h(PinMarkIcon)) : null),
      previewText ? h('span', { className: 'bt-row-preview' }, previewText) : null)
    : null)
}

/**
 * DS Bot specific slot rendered between the Main Bot card and ordinary chats.
 * Entries keep registration priority/order, are capped so plugins cannot crowd
 * out chats, and open the `main` slot panel keyed by their id by default.
 */
export function SidebarPinnedRows(props) {
  if (typeof props.useRoster === 'function') return h(ConnectedPinnedRows, props)
  return h(PinnedRowsContent, props)
}

function ConnectedPinnedRows({ useRoster, ...props }) {
  const roster = useRoster(snapshot => snapshot)
  return h(PinnedRowsContent, { ...props, roster })
}

function PinnedRowsContent({
  registry = slots, wide, activePanel, onSelectPanel, roster, limit = MAX_SIDEBAR_PINNED_ENTRIES,
}) {
  const entries = useSlotEntries(registry, SIDEBAR_PINNED_SLOT)
  // The host roster contains mutable team data; plugins only see this frozen projection.
  const projected = useMemo(() => projectBotRoster(roster), [roster])
  if (entries.length === 0) return null
  const cap = Number.isInteger(limit) && limit >= 0 ? limit : MAX_SIDEBAR_PINNED_ENTRIES
  const visible = distinctRows(entries).slice(0, cap)
  if (visible.length === 0) return null
  const mainBot = projected.mainBotId && Object.hasOwn(projected.byId, projected.mainBotId)
    ? projected.byId[projected.mainBotId]
    : (projected.bots.find(bot => bot?.main) ?? projected.bots[0])
  return h(Fragment, null, visible.map(entry => {
    const id = entry.id ?? entry.key ?? String(entry.order)
    const routeId = entry.key ?? entry.id ?? String(entry.order)
    const active = activePanel === routeId
    const select = () => onSelectPanel?.(routeId)
    const label = resolveLabel(entry)
    const preview = resolveOption(entry, 'preview')
    const icon = entry?.options?.icon ?? entry?.meta?.icon
    const bot = resolvePinnedBot(projected, entry, roster)
    return h(SlotEntryView, {
      key: routeId,
      name: SIDEBAR_PINNED_SLOT,
      entry,
      registry,
      owner: {
        id, wide, active, select, onSelect: select, roster: projected, mainBot, bot,
        label, preview, icon, PinnedRow: PinnedPluginRow,
      },
    })
  }))
}
