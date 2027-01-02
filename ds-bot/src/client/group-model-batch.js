// Changing every member of a group chat, and the group's own Session, to one model.
// Kept free of React so the rules are testable: how a Bot runs is its own property, so a
// member on a local agent keeps that and is reported as skipped instead of being moved
// onto a DS Bot model; the group's own Session is not a Bot, so it moves through its own
// host call.
import { isLocalRoute } from '../shared/agent-routes.js'
import { SKIP_CANCELLED, SKIP_CONFLICT, SKIP_LOCAL_AGENT, SKIP_UNAVAILABLE, modelRefOf } from './bot-model-batch.js'

// Whether an owner already runs on the pick. `effort` undefined means the level was not
// part of the pick, so whatever level the owner has is left alone.
const onPick = (owner, ref, effort) => owner.model === ref && (effort === undefined || (owner.effort ?? null) === effort)
const canUseModel = (models, ref) => (models ?? []).some(model => model.ref === ref && model.needsKey !== true)
const sameMemberState = (planned, current) => current !== undefined
  && (planned.model ?? null) === (current.model ?? null)
  && modelRefOf(planned) === modelRefOf(current)
  && (planned.effort ?? null) === (current.effort ?? null)

// One entry per member: `keep` means it already runs on the pick, `skip` means a rule
// leaves it alone, and `change` is what the user asked for.
export function planGroupModelChange(members, ref, models, effort) {
  const served = canUseModel(models, ref)
  return (members ?? []).map((bot) => {
    const current = modelRefOf(bot)
    if (isLocalRoute(current)) return { bot, action: 'skip', reason: SKIP_LOCAL_AGENT }
    if (!served) return { bot, action: 'skip', reason: SKIP_UNAVAILABLE }
    if (onPick(bot, ref, effort)) return { bot, action: 'keep' }
    return { bot, action: 'change' }
  })
}

// The group's own Session goes first, so a pick the host refuses changes nothing at all;
// then one member at a time, so two host calls cannot land at once and one failure never
// stops the members after it. The group's own entry carries `group: true`.
export async function runGroupModelChange({ members, room, ref, effort, models, updateBot, setRoomModel, latestMember, isCancelled }) {
  const results = []
  const served = canUseModel(models, ref)
  if (room !== undefined) {
    const own = { id: room.id, name: room.name, group: true }
    if (!served) {
      results.push({ ...own, status: 'skipped', reason: SKIP_UNAVAILABLE })
    } else if (onPick(room, ref, effort)) {
      results.push({ ...own, status: 'unchanged' })
    } else {
      try {
        await setRoomModel(room.id, ref, effort)
        results.push({ ...own, status: 'updated' })
      } catch (failure) {
        results.push({ ...own, status: 'failed', message: failure?.message ?? String(failure) })
        return results
      }
    }
  }
  for (const entry of planGroupModelChange(members, ref, models, effort)) {
    const { bot } = entry
    if (entry.action === 'skip') {
      results.push({ id: bot.id, name: bot.name, status: 'skipped', reason: entry.reason })
      continue
    }
    if (entry.action === 'keep') {
      results.push({ id: bot.id, name: bot.name, status: 'unchanged' })
      continue
    }
    // Stop writing unstarted members when the caller closed the panel mid-batch, without
    // misreporting that cancellation as a concurrent edit conflict.
    if (typeof isCancelled === 'function' && isCancelled()) {
      results.push({ id: bot.id, name: bot.name, status: 'skipped', reason: SKIP_CANCELLED })
      continue
    }
    // Re-check against the live roster before writing so an explicit single-member or
    // external model change made while earlier RPCs were in flight is never overwritten.
    if (typeof latestMember === 'function') {
      const current = latestMember(bot.id)
      if (!sameMemberState(bot, current)) {
        if (current !== undefined && isLocalRoute(modelRefOf(current))) {
          results.push({ id: bot.id, name: bot.name, status: 'skipped', reason: SKIP_LOCAL_AGENT })
        } else if (current !== undefined && onPick(current, ref, effort)) {
          results.push({ id: bot.id, name: bot.name, status: 'unchanged' })
        } else {
          results.push({ id: bot.id, name: bot.name, status: 'skipped', reason: SKIP_CONFLICT })
        }
        continue
      }
    }
    try {
      await updateBot(
        bot.id,
        effort === undefined ? { model: ref } : { model: ref, effort },
        { expectedModel: bot.model ?? null, expectedEffort: bot.effort ?? null },
      )
      results.push({ id: bot.id, name: bot.name, status: 'updated' })
    } catch (failure) {
      if (failure?.code === 'bot/conflict' || failure?.code === 'bot/stale') {
        results.push({ id: bot.id, name: bot.name, status: 'skipped', reason: SKIP_CONFLICT })
      } else {
        results.push({ id: bot.id, name: bot.name, status: 'failed', message: failure?.message ?? String(failure) })
      }
    }
  }
  return results
}
