// Read-only Bot appearance surface for desktop UI plugins plus the host-rendered
// avatar primitives they can mount. The projection intentionally carries only what
// a plugin needs to draw a Bot's real mark: identity, role flags and the resolved
// look (shape/color/photo). Mutable team state and host paths never leave here.
import { createElement as h, isValidElement } from 'react'
import { BotAvatar, BotMark } from '../../../ds-bot/src/client/mark.js'
import { lookOf } from '../../../ds-bot/src/shared/characters.js'
import { deepEqual, isMainOf } from '../../../ds-bot/src/client/sources.js'

const EMPTY_BOTS = Object.freeze([])
const EMPTY_BY_ID = Object.freeze({})
export const EMPTY_BOT_ROSTER = Object.freeze({
  ready: false,
  mainBotId: null,
  bots: EMPTY_BOTS,
  byId: EMPTY_BY_ID,
})

function projectBot(roster, bot) {
  const look = lookOf(bot)
  const avatar = { shape: look.shape, color: look.color }
  if (typeof look.image === 'string' && look.image !== '') avatar.image = look.image
  return Object.freeze({
    id: bot.id,
    name: typeof bot.name === 'string' && bot.name !== '' ? bot.name : bot.id,
    role: typeof bot.role === 'string' ? bot.role : '',
    main: isMainOf(roster, bot.id)
      || (!Array.isArray(roster.mainBotIds) && (roster.mainBotId === bot.id || bot.main === true)),
    pinned: bot.pinned === true,
    color: look.color,
    avatar: Object.freeze(avatar),
  })
}

export function projectBotRoster(roster) {
  if (!roster || typeof roster !== 'object' || !Array.isArray(roster.bots)) return EMPTY_BOT_ROSTER
  const bots = []
  const byId = {}
  for (const bot of roster.bots) {
    if (!bot || typeof bot.id !== 'string' || bot.id === '') continue
    if (Object.hasOwn(byId, bot.id)) continue
    const appearance = projectBot(roster, bot)
    bots.push(appearance)
    byId[bot.id] = appearance
  }
  if (bots.length === 0 && roster.ready !== true) return EMPTY_BOT_ROSTER
  const mainBotId = typeof roster.mainBotId === 'string' && Object.hasOwn(byId, roster.mainBotId)
    ? roster.mainBotId
    : (bots.find(bot => bot.main)?.id ?? null)
  return Object.freeze({
    ready: roster.ready === true,
    mainBotId,
    bots: Object.freeze(bots),
    byId: Object.freeze(byId),
  })
}

/** Stable observable read-only projection over the team's roster source. */
export function createBotRosterService(rosterSource) {
  let lastRaw
  let projected = EMPTY_BOT_ROSTER
  const read = () => {
    const raw = rosterSource?.getSnapshot?.()
    if (raw !== lastRaw) {
      lastRaw = raw
      const next = projectBotRoster(raw)
      projected = deepEqual(projected, next) ? projected : next
    }
    return projected
  }
  const subscribe = (listener) => {
    if (typeof listener !== 'function' || typeof rosterSource?.subscribe !== 'function') return () => {}
    let last = read()
    const stop = rosterSource.subscribe(() => {
      const next = read()
      if (next === last) return
      last = next
      listener()
    })
    return typeof stop === 'function' ? stop : () => {}
  }
  const service = {
    getSnapshot: read,
    subscribe,
    /** Resolve an appearance by canonical Bot id, current session or any chat part. */
    get(id) {
      const snapshot = read()
      if (typeof id !== 'string' || id === '') return undefined
      if (Object.hasOwn(snapshot.byId, id)) return snapshot.byId[id]
      const raw = rosterSource?.getSnapshot?.()
      const bot = raw?.byId?.[id]
      return bot && typeof bot.id === 'string' && Object.hasOwn(snapshot.byId, bot.id)
        ? snapshot.byId[bot.id]
        : undefined
    },
  }
  return Object.freeze(service)
}

function normalizeNativeBot(bot) {
  if (!bot || typeof bot !== 'object') return bot
  if (bot.color === undefined && typeof bot.avatar?.color === 'string') {
    return { ...bot, color: bot.avatar.color }
  }
  return bot
}

function renderIcon(icon, size) {
  if (icon === undefined || icon === null || icon === false) return null
  if (typeof icon === 'string' || typeof icon === 'number' || isValidElement(icon)) return icon
  if (typeof icon === 'function' || typeof icon === 'object') return h(icon, { size })
  return null
}

/**
 * Native Bot avatar with an optional plugin icon seated at the bottom-right,
 * mirroring the group chat avatar cluster. Both layers render with host styles.
 */
export function StackedBotAvatar({ bot, icon, size = 36, state, live = false, badge = false, label }) {
  const hasBot = Boolean(bot?.avatar || bot?.id)
  const iconNode = renderIcon(icon, Math.round(size * 0.55))
  if (!hasBot && !iconNode) return null
  return h('span', {
    className: `dsb-pinned-avatar${hasBot ? '' : ' dsb-pinned-avatar-solo'}`,
    style: { width: size, height: size },
    ...(typeof label === 'string' && label !== '' ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true }),
  },
  hasBot && !iconNode
    ? h(BotAvatar, { bot: normalizeNativeBot(bot), size, state, live, badge })
    : null,
  hasBot && iconNode
    ? h('span', { className: 'dsb-pinned-avatar-bot' },
      h(BotMark, { bot: normalizeNativeBot(bot), size, state, live, label }))
    : null,
  iconNode ? h('span', { className: 'dsb-pinned-avatar-icon' }, iconNode) : null)
}

export const botAvatarService = Object.freeze({
  /** Host Bot avatar (same mark/badges as chat rows). Accepts roster appearance objects. */
  BotAvatar: function HostBotAvatar(props) {
    const main = props.main === undefined && props.bot?.main === true ? true : props.main
    return h(BotAvatar, { ...props, main, bot: normalizeNativeBot(props.bot) })
  },
  /** Static host Bot mark (no live animation layer). */
  BotMark: function HostBotMark(props) {
    return h(BotMark, { ...props, bot: normalizeNativeBot(props.bot) })
  },
  /** Native Bot mark with a plugin icon overlaid at the bottom-right. */
  StackedAvatar: StackedBotAvatar,
})
