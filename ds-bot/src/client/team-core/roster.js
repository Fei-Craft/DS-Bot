// Roster indexing & lookup helpers for team-core, building on the dependency-free
// source primitives in `../sources.js`.
import { TURN_PAUSED_PART_SWITCH } from '../../shared/failure-recovery.js'

export {
  batchSources,
  createSource,
  EMPTY_ROSTER,
  isMainOf,
  sectionCollapsed,
  indexRoster,
  isAgentSession,
  heldCardKey,
  countCards,
} from '../sources.js'

// A Bot id or a group chat id, or any part of either's chat, resolves to its current part.
export function partForRoster(roster, id) {
  const bot = roster?.byId?.[id]
  if (bot !== undefined) return bot.sessionId ?? bot.id
  const room = roster?.roomsById?.[id]
  return room === undefined ? id : (room.sessionId ?? room.id)
}

// Resolve the Bot or group entry owning any session or part id.
export function ownerOfSession(roster, sessionId) {
  if (!roster || !sessionId) return undefined
  if (roster.byId?.[sessionId] !== undefined) return roster.byId[sessionId]
  if (roster.roomsById?.[sessionId] !== undefined) return roster.roomsById[sessionId]
  return Object.values(roster.byId ?? {}).find(bot => (bot.sessionId ?? bot.id) === sessionId)
    ?? Object.values(roster.roomsById ?? {}).find(room => (room.sessionId ?? room.id) === sessionId)
}

// A part can pause before DSH emits a failed-turn row, so use the saved roster failure.
export function partSwitchPauses(roster, sessionId) {
  const room = roster.roomsById?.[sessionId]
  const bot = room === undefined ? ownerOfSession(roster, sessionId) : undefined
  const entries = room === undefined
    ? (bot === undefined ? [] : [[bot, sessionId === bot.id ? (bot.sessionId ?? bot.id) : sessionId]])
    : (room.members ?? []).flatMap(id => {
        const member = roster.byId?.[id]
        return member === undefined ? [] : (room.parts ?? []).map(partId => [member, partId])
      })
  return entries.flatMap(([owner, partId]) => {
    const failure = owner.failures?.[partId]
    return failure?.code === TURN_PAUSED_PART_SWITCH ? [{ owner, partId, failure }] : []
  })
}

// Canonical visit-tracking key: Bots and group chats span parts, so last-left timestamps
// are keyed by the stable Bot or room id rather than an ephemeral segment id.
export function seenKeyOf(roster, id) {
  return roster?.byId?.[id]?.id ?? roster?.roomsById?.[id]?.id ?? id
}
