// Shared `state` pull engine: serializes out-of-order responses, short-circuits
// when `liveKey` is unchanged, hydrates ref-based avatars, reconciles optimistic
// section fold writes, persists cold-start prefs, and reports removed chats.
import { createAvatarRefCache } from '../avatar-refs.js'
import { language } from '../i18n.js'
import { deepEqual } from '../sources.js'
import { indexRoster } from './roster.js'
import { persistPrefs } from './store.js'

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

    if (isDelta || !liveSame) {
      for (const [key, slice] of [['activity', activity], ['work', work], ['computerLive', computer]]) {
        if (value[key] !== undefined && (isDelta || !deepEqual(value[key], slice.getSnapshot()))) slice.set(value[key])
      }
      if (value.memoryNews !== undefined) store.noteMemoryNews(value.memoryNews)
      onLiveValue?.(value)
    }

    const current = roster.getSnapshot()
    const deltaHasChanges = isDelta && Object.keys(value.liveVersions).length > 0
    const liveChanged = deltaHasChanges || (value.liveKey !== undefined && value.liveKey !== prevLiveKey)
    const applyLiveRoster = (base) => {
      if (!base.ready) return
      if (!isDelta && appliedRosterLiveKey !== undefined && value.liveKey !== undefined && value.liveKey === appliedRosterLiveKey) return
      const changed = isDelta ? mergeLiveRosterDelta(value, base) : diffLiveRosterFields(value, base)
      if (Object.keys(changed).length > 0) roster.set({ ...base, ...changed })
      if (deltaHasChanges) appliedLiveVersions = { ...appliedLiveVersions, ...value.liveVersions }
      if (value.liveKey !== undefined) appliedRosterLiveKey = value.liveKey
    }
    if (value.unchanged || (!avatarIncomplete && value.revision === current.revision && value.modelsKey === current.modelsKey)) {
      applyLiveRoster(current)
      return liveChanged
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
      applyLiveRoster(latest)
      return liveChanged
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
  }

  return { pull, reset, avatarRefs }
}
