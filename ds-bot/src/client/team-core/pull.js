// Shared `state` pull engine: serializes out-of-order responses, short-circuits
// when `liveKey` is unchanged, hydrates ref-based avatars, reconciles optimistic
// section fold writes, persists cold-start prefs, and reports removed chats.
import { createAvatarRefCache } from '../avatar-refs.js'
import { language } from '../i18n.js'
import { batchSources, deepEqual, shareMap, shareScopedMap } from '../sources.js'
import { indexRoster } from './roster.js'
import { persistPrefs } from './store.js'

const WORK_MAP_KEYS = new Set(['bots', 'agents', 'rooms', 'delegations', 'waiting', 'turns', 'steered', 'canBackground'])
const COMPUTER_MAP_KEYS = new Set(['bots', 'asks', 'holds'])

function hasNonTailRosterDiff(changed, prevTails) {
  const keys = Object.keys(changed)
  if (keys.length === 0) return false
  if (keys.some(key => key !== 'botTails')) return true
  const nextTails = changed.botTails
  if (!nextTails || typeof nextTails !== 'object') return true
  if (!prevTails || typeof prevTails !== 'object') return true
  for (const id of Object.keys(nextTails)) {
    if (!Object.hasOwn(prevTails, id)) return true
  }
  return false
}

// Live roster fields sent by `ds-bot/src/host/channel.js` that can change without
// bumping `state.revision`. Each entry specifies its comparison mode and default.
export const LIVE_ROSTER_FIELDS = [
  { key: 'readOnly', mode: 'nullable', fallback: null },
  { key: 'secretStore', mode: 'json', fallback: {} },
  { key: 'secrets', mode: 'json', fallback: [] },
  { key: 'connectors', mode: 'json', fallback: [] },
  { key: 'capabilityStatuses', mode: 'json', fallback: {} },
  { key: 'phone', mode: 'json', fallback: null },
  { key: 'cloudAuth', mode: 'json', fallback: null },
  { key: 'api', mode: 'json', fallback: null },
  { key: 'learning', mode: 'json', fallback: {} },
  { key: 'learningSettled', mode: 'json', fallback: {} },
  { key: 'btwCards', mode: 'json', fallback: {} },
  { key: 'sideChats', mode: 'json', fallback: {} },
  { key: 'sideAppOpens', mode: 'json', fallback: {} },
  { key: 'imStatus', mode: 'json', fallback: {} },
  { key: 'imVia', mode: 'json', fallback: {} },
  { key: 'apiVia', mode: 'json', fallback: {} },
  { key: 'memoryReviews', mode: 'json', fallback: {} },
  { key: 'plugins', mode: 'json', fallback: null },
  { key: 'inbox', mode: 'json', fallback: null },
  { key: 'botTails', mode: 'json', fallback: {} },
  { key: 'speech', mode: 'boolean', fallback: false },
  { key: 'telemetryPrompt', mode: 'boolean', fallback: false },
  { key: 'releaseNotes', mode: 'json', fallback: null },
  { key: 'corruptSessions', mode: 'json', fallback: {} },
]

export function diffLiveRosterFields(value, base) {
  const next = {}
  for (const field of LIVE_ROSTER_FIELDS) {
    const incoming = value[field.key]
    if (incoming === undefined) continue
    if (field.mode === 'nullable') {
      if ((incoming ?? null) !== (base[field.key] ?? null)) next[field.key] = incoming
    } else if (field.mode === 'boolean') {
      if (Boolean(incoming) !== Boolean(base[field.key])) next[field.key] = Boolean(incoming)
    } else if (!deepEqual(incoming, base[field.key] ?? field.fallback)) {
      next[field.key] = incoming
    }
  }
  return next
}

export function collectRemovedChatIds(prevRoster, nextRoster) {
  if (!prevRoster?.ready) return []
  const removed = []
  for (const [id, bot] of Object.entries(prevRoster.byId ?? {})) {
    const stableId = bot?.id ?? id
    if (nextRoster.byId?.[stableId] === undefined) removed.push(id)
  }
  for (const [id, room] of Object.entries(prevRoster.roomsById ?? {})) {
    const stableId = room?.id ?? id
    if (nextRoster.roomsById?.[stableId] === undefined) removed.push(id)
  }
  for (const id of Object.keys(prevRoster.agentOf ?? {})) {
    if (nextRoster.agentOf?.[id] === undefined) removed.push(id)
  }
  return removed
}

export function createTeamPull({
  call,
  store,
  foldWrites = null,
  avatarRefs = createAvatarRefCache(call),
  storage = globalThis.localStorage,
  onLiveValue = null,
  onHydrated = null,
  onChatsRemoved = null,
} = {}) {
  const { roster, activity, work, computer } = store
  let pulls = 0
  let applied = 0
  let avatarIncomplete = false
  let liveKey
  let appliedRosterLiveKey
  let lastSessionQueues

  const pull = async () => {
    const order = ++pulls
    const known = roster.getSnapshot()
    const since = avatarIncomplete ? -1 : known.revision
    // Capture the base before awaiting: overlapping polls may finish in
    // either order. Never apply a patch to a later window snapshot.
    const baseTails = known.ready && appliedRosterLiveKey !== undefined ? known.botTails : undefined
    let value = await call('state', {
      since,
      models: known.modelsKey ?? '',
      live: appliedRosterLiveKey,
      ...(baseTails ? { patchTails: true } : {}),
      locale: language(),
      avatars: 'ref',
    })
    if (order < applied) return false
    applied = order
    if (baseTails && value.unchanged && value.tailPatch) {
      const patch = value.tailPatch
      const botTails = Object.keys(patch).length ? { ...baseTails, ...patch } : baseTails
      value = { ...value, botTails }
    }

    const applyLive = () => {
      const liveSame = liveKey !== undefined && value.liveKey !== undefined && value.liveKey === liveKey
      if (value.liveKey !== undefined) liveKey = value.liveKey
      if (liveSame) return false
      let changed = false
      if (value.activity !== undefined) {
        const prevActivity = activity.getSnapshot()
        const nextActivity = shareMap(value.activity, prevActivity)
        if (nextActivity !== prevActivity) {
          activity.set(nextActivity)
          changed = true
        }
      }
      if (value.work !== undefined) {
        const prevWork = work.getSnapshot()
        const nextWork = shareScopedMap(value.work, prevWork, WORK_MAP_KEYS)
        if (nextWork !== prevWork) {
          work.set(nextWork)
          changed = true
        }
      }
      if (value.computerLive !== undefined) {
        const prevComputer = computer.getSnapshot()
        const nextComputer = shareScopedMap(value.computerLive, prevComputer, COMPUTER_MAP_KEYS)
        if (nextComputer !== prevComputer) {
          computer.set(nextComputer)
          changed = true
        }
      }
      if (value.memoryNews !== undefined && store.noteMemoryNews(value.memoryNews) === true) {
        changed = true
      }
      let nextLiveValue = value
      if (value.sessionQueues !== undefined) {
        const nextQueues = shareMap(value.sessionQueues, lastSessionQueues)
        if (nextQueues !== lastSessionQueues) {
          lastSessionQueues = nextQueues
          changed = true
        }
        nextLiveValue = { ...value, sessionQueues: nextQueues }
      } else {
        lastSessionQueues = undefined
      }
      onLiveValue?.(nextLiveValue)
      return changed
    }

    const applyLiveOnly = (baseRoster) => {
      const prevLiveKey = appliedRosterLiveKey
      const liveChanged = value.liveKey !== undefined && value.liveKey !== prevLiveKey
      const rosterLiveSame = appliedRosterLiveKey !== undefined && value.liveKey !== undefined && value.liveKey === appliedRosterLiveKey
      let nonTailLiveChanged = false
      let rosterUrgent = false
      batchSources(() => {
        if (!rosterLiveSame) {
          const changed = diffLiveRosterFields(value, baseRoster)
          if (Object.keys(changed).length > 0 && baseRoster.ready) {
            rosterUrgent = hasNonTailRosterDiff(changed, baseRoster.botTails)
            roster.set({ ...baseRoster, ...changed })
          }
          if (value.liveKey !== undefined && baseRoster.ready) appliedRosterLiveKey = value.liveKey
        }
        nonTailLiveChanged = applyLive()
      })
      return liveChanged ? (nonTailLiveChanged || rosterUrgent) : false
    }

    const current = roster.getSnapshot()
    if (value.unchanged || (!avatarIncomplete && value.revision === current.revision && value.modelsKey === current.modelsKey)) {
      return applyLiveOnly(current)
    }

    const { state: hydrated, incomplete } = await avatarRefs.hydrate(value)
    if (order < applied) return false
    avatarIncomplete = incomplete

    const latest = roster.getSnapshot()
    const sameState = hydrated.revision === latest.revision && hydrated.modelsKey === latest.modelsKey && latest.ready
    const avatarsChanged = sameState && (
      (hydrated.bots ?? []).some(bot => bot?.avatar?.image !== latest.byId?.[bot.id]?.avatar?.image)
      || (hydrated.rooms ?? []).some(room => room?.avatar?.image !== latest.roomsById?.[room.id]?.avatar?.image)
    )
    if (sameState && !avatarsChanged) {
      return applyLiveOnly(latest)
    }

    // In a window with no visit record yet, everything already there counts as seen.
    if (!store.hasSeenRecords()) {
      store.leaveVisits([...(hydrated.bots ?? []), ...(hydrated.rooms ?? [])].map(entry => entry.id))
    }

    const sections = foldWrites ? foldWrites.reconcile(hydrated.sections, hydrated.revision) : hydrated.sections
    const indexed = indexRoster({ ...hydrated, sections }, latest.ready ? latest : null)
    const removed = collectRemovedChatIds(latest, indexed)
    if (removed.length > 0) onChatsRemoved?.(removed, latest, indexed)

    // Commit `roster` and `work`/live updates together inside one batch so subscribers
    // (especially `followWork`) never see a new `work` snapshot paired with an old `roster`
    // (or vice versa) across foreground-to-task handoffs or part switches.
    batchSources(() => {
      roster.set(indexed)
      if (value.liveKey !== undefined) appliedRosterLiveKey = value.liveKey
      applyLive()
    })
    persistPrefs(indexed.prefs, storage)
    onHydrated?.(indexed, latest)
    return true
  }

  const reset = () => {
    avatarRefs.clear()
    avatarIncomplete = false
    liveKey = undefined
    appliedRosterLiveKey = undefined
    lastSessionQueues = undefined
  }

  return { pull, reset, avatarRefs }
}
