// Shared `state` pull engine: serializes out-of-order responses, short-circuits
// when `liveKey` is unchanged, hydrates ref-based avatars, reconciles optimistic
// section fold writes, persists cold-start prefs, and reports removed chats.
import { createAvatarRefCache } from '../avatar-refs.js'
import { language } from '../i18n.js'
import { deepEqual, shareMap, shareScopedMap } from '../sources.js'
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
  ['readOnly', null, 'nullable'],
  'secretStore', ['secrets', []], ['connectors', []], 'capabilityStatuses',
  ['phone', null], ['cloudAuth', null], ['api', null], 'learning', 'learningSettled',
  'btwCards', 'sideChats', 'sideAppOpens', 'imStatus', 'imVia',
  'apiVia', 'memoryReviews', ['plugins', null], ['inbox', null], 'botTails',
  ['speech', false, 'boolean'], ['telemetryPrompt', false, 'boolean'], ['releaseNotes', null], 'corruptSessions',
].map(entry => (typeof entry === 'string'
  ? { key: entry, mode: 'json', fallback: {} }
  : { key: entry[0], mode: entry[2] ?? 'json', fallback: entry[1] }))

const LIVE_ROSTER_FIELD_MAP = new Map(LIVE_ROSTER_FIELDS.map(field => [field.key, field]))

function assignLiveField(next, field, incoming, current, checkEqual) {
  if (incoming === undefined) return
  if (field.mode === 'nullable') {
    if ((incoming ?? null) !== (current ?? null)) next[field.key] = incoming
  } else if (field.mode === 'boolean') {
    if (Boolean(incoming) !== Boolean(current)) next[field.key] = Boolean(incoming)
  } else if (!checkEqual || !deepEqual(incoming, current ?? field.fallback)) {
    next[field.key] = incoming
  }
}

export function diffLiveRosterFields(value, base) {
  const next = {}
  for (const field of LIVE_ROSTER_FIELDS) assignLiveField(next, field, value[field.key], base[field.key], true)
  return next
}

// Fast delta merge for versioned `liveDelta` payloads: touches only keys present
// in `value` and skips `deepEqual` on unchanged `LIVE_ROSTER_FIELDS`.
export function mergeLiveRosterDelta(value, base) {
  const next = {}
  for (const key of Object.keys(value)) {
    const field = LIVE_ROSTER_FIELD_MAP.get(key)
    if (field !== undefined) assignLiveField(next, field, value[key], base[key], false)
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
  let appliedLiveVersions = {}
  let lastSessionQueues

  const pull = async () => {
    const order = ++pulls
    const known = roster.getSnapshot()
    const since = avatarIncomplete ? -1 : known.revision
    const value = await call('state', {
      since,
      models: known.modelsKey ?? '',
      live: appliedRosterLiveKey,
      liveVersions: known.ready ? appliedLiveVersions : {},
      locale: language(),
      avatars: 'ref',
    })
    if (order < applied) return false
    applied = order

    const prevLiveKey = appliedRosterLiveKey
    const isDelta = value.liveDelta === true && value.liveVersions !== null && typeof value.liveVersions === 'object' && !Array.isArray(value.liveVersions)
    const liveSame = !isDelta && liveKey !== undefined && value.liveKey !== undefined && value.liveKey === liveKey
    if (value.liveKey !== undefined) liveKey = value.liveKey

    let nonTailLiveChanged = false
    if (!liveSame) {
      if (value.activity !== undefined) {
        const prevActivity = activity.getSnapshot()
        const nextActivity = shareMap(value.activity, prevActivity)
        if (nextActivity !== prevActivity) {
          activity.set(nextActivity)
          nonTailLiveChanged = true
        }
      }
      if (value.work !== undefined) {
        const prevWork = work.getSnapshot()
        const nextWork = shareScopedMap(value.work, prevWork, WORK_MAP_KEYS)
        if (nextWork !== prevWork) {
          work.set(nextWork)
          nonTailLiveChanged = true
        }
      }
      if (value.computerLive !== undefined) {
        const prevComputer = computer.getSnapshot()
        const nextComputer = shareScopedMap(value.computerLive, prevComputer, COMPUTER_MAP_KEYS)
        if (nextComputer !== prevComputer) {
          computer.set(nextComputer)
          nonTailLiveChanged = true
        }
      }
      if (value.memoryNews !== undefined && store.noteMemoryNews(value.memoryNews) === true) {
        nonTailLiveChanged = true
      }
      let nextLiveValue = value
      if (value.sessionQueues !== undefined) {
        const nextQueues = shareMap(value.sessionQueues, lastSessionQueues)
        if (nextQueues !== lastSessionQueues) {
          lastSessionQueues = nextQueues
          nonTailLiveChanged = true
        }
        nextLiveValue = { ...value, sessionQueues: nextQueues }
      } else if (!isDelta) {
        lastSessionQueues = undefined
      }
      onLiveValue?.(nextLiveValue)
    }

    const current = roster.getSnapshot()
    const deltaHasChanges = isDelta && Object.keys(value.liveVersions).length > 0
    const liveChanged = deltaHasChanges || (value.liveKey !== undefined && value.liveKey !== prevLiveKey)
    const applyLiveRoster = (base) => {
      if (!base.ready) return false
      if (!isDelta && appliedRosterLiveKey !== undefined && value.liveKey !== undefined && value.liveKey === appliedRosterLiveKey) return false
      const changed = isDelta ? mergeLiveRosterDelta(value, base) : diffLiveRosterFields(value, base)
      let rosterUrgent = false
      if (Object.keys(changed).length > 0) {
        rosterUrgent = hasNonTailRosterDiff(changed, base.botTails)
        roster.set({ ...base, ...changed })
      }
      if (deltaHasChanges) appliedLiveVersions = { ...appliedLiveVersions, ...value.liveVersions }
      if (value.liveKey !== undefined) appliedRosterLiveKey = value.liveKey
      return rosterUrgent
    }
    if (value.unchanged || (!avatarIncomplete && value.revision === current.revision && value.modelsKey === current.modelsKey)) {
      const rosterUrgent = applyLiveRoster(current)
      return liveChanged ? (nonTailLiveChanged || rosterUrgent) : false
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
      const rosterUrgent = applyLiveRoster(latest)
      return liveChanged ? (nonTailLiveChanged || rosterUrgent) : false
    }

    // In a window with no visit record yet, everything already there counts as seen.
    if (!store.hasSeenRecords()) {
      store.leaveVisits([...(hydrated.bots ?? []), ...(hydrated.rooms ?? [])].map(entry => entry.id))
    }

    const sections = foldWrites ? foldWrites.reconcile(hydrated.sections, hydrated.revision) : hydrated.sections
    const nextState = { ...hydrated, sections }
    // Preserve client model catalog when the host omitted unchanged `models` on a revision update.
    if (nextState.models === undefined && latest.ready && nextState.modelsKey === latest.modelsKey) {
      nextState.models = latest.models
    }
    // Preserve unchanged live roster slices omitted from delta revision responses.
    if (isDelta && latest.ready) {
      for (const field of LIVE_ROSTER_FIELDS) {
        if (nextState[field.key] === undefined && latest[field.key] !== undefined) {
          nextState[field.key] = latest[field.key]
        }
      }
    }
    const indexed = indexRoster(nextState, latest.ready ? latest : null)
    const removed = collectRemovedChatIds(latest, indexed)
    if (removed.length > 0) onChatsRemoved?.(removed, latest, indexed)

    roster.set(indexed)
    if (deltaHasChanges) appliedLiveVersions = { ...appliedLiveVersions, ...value.liveVersions }
    if (value.liveKey !== undefined) appliedRosterLiveKey = value.liveKey
    persistPrefs(indexed.prefs, storage)
    onHydrated?.(indexed, latest)
    return true
  }

  const reset = () => {
    avatarRefs.clear()
    avatarIncomplete = false
    liveKey = undefined
    appliedRosterLiveKey = undefined
    appliedLiveVersions = {}
    lastSessionQueues = undefined
  }

  return { pull, reset, avatarRefs }
}
