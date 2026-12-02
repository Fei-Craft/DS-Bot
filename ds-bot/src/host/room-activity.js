// What each speaking member is doing, as the group activity bar shows it: the
// phrase key the client turns into copy, the first line of its current reasoning,
// and the absolute start its elapsed time counts from.
import { activityKeyOfWork, thinkingSummary } from '../shared/activity.js'

export function speakingInfoOf(round, room, work, reasoningOf) {
  const byBot = new Map((work ?? []).map(entry => [entry?.botId, entry]))
  const info = {}
  for (const slot of round?.slots ?? []) {
    if (slot?.status !== 'speaking') continue
    const doing = byBot.get(slot.id)
    const sessionId = room?.sessions?.[slot.id]
    const since = Number.isFinite(doing?.since)
      ? doing.since
      : Number.isFinite(slot.speakingSince) ? slot.speakingSince : 0
    info[slot.id] = {
      activity: activityKeyOfWork(doing ?? {}),
      thinking: thinkingSummary(sessionId === undefined ? '' : reasoningOf?.(sessionId) ?? ''),
      since,
    }
  }
  return info
}
