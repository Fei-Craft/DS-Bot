import * as SecureStore from './storage'
import {
  deviceIdFor,
  generateKeyPair,
  isWsLinkDial,
  LEGACY_CHANNEL_ID,
  mergeHostChannels,
  randomToken,
  resolveOrderedChannels,
  sanitizeChannelDescriptor,
  synthesizeLegacyChannel,
  type ChannelEndpointDescriptor,
  type DeviceIdentity,
  type PairingOffer,
  type StoredChannelEntry,
} from '../../link/src/index.ts'
import { pairingOfferToChannels } from './channels/helpers.ts'

export interface PhoneIdentity extends DeviceIdentity {
  accessToken: string
}

export interface ChannelAttemptSummary {
  at: number
  ok: boolean
  code?: string
  rttMs?: number
}

export interface SavedComputer {
  /** Backward-compatible primary URL mirroring the highest-priority enabled ws-link channel. */
  server: string
  hostDeviceId: string
  hostKey: string
  name: string
  device?: 'browser'
  /** Ordered multi-channel list; omitted on legacy entries (synthesized from `server` on read). */
  channels?: StoredChannelEntry[]
  /** User-defined local channel priority order; omitted follows desktop host priority. */
  localChannelOrder?: string[]
  /** Last synced desktop `link-channels` manifest version. */
  channelSyncVersion?: number
  /** Last successful channel ID and timestamp (used as a periodic-sync fast-path hint). */
  lastGoodChannel?: { id: string; at: number }
}

export interface StoredComputer extends SavedComputer { addedAt: number }
interface ComputerList { activeId: string | null; computers: StoredComputer[] }

export type LocalChannelInput = Omit<StoredChannelEntry, 'source'>

const IDENTITY = 'dsbot.identity'
const COMPUTER = 'dsbot.computer'
const COMPUTERS = 'dsbot.computers'
const PREFS = 'dsbot.prefs'
const LOCAL = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }

// Serialize computer-list mutations so concurrent attempt recording, channel syncs, and user
// edits never clobber each other through overlapping read-modify-write cycles.
let computersWriteTail: Promise<void> = Promise.resolve()

async function withComputersLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = computersWriteTail
  let release!: () => void
  computersWriteTail = new Promise<void>(resolve => { release = resolve })
  await prev
  try {
    return await fn()
  } finally {
    release()
  }
}

function validIdentity(value: unknown): value is PhoneIdentity {
  const identity = value as Partial<PhoneIdentity> | null
  if (typeof identity?.publicKey !== 'string' || typeof identity.privateKey !== 'string' || typeof identity.accessToken !== 'string') return false
  try { return deviceIdFor(identity.publicKey) === identity.deviceId } catch { return false }
}

async function read(key: string): Promise<unknown> {
  const text = await SecureStore.getItemAsync(key, LOCAL)
  if (text === null) return undefined
  try { return JSON.parse(text) } catch { return undefined }
}

function projectPrimaryServer(
  channels: readonly StoredChannelEntry[],
  localChannelOrder: readonly string[] | undefined,
): string {
  const orderedEnabled = resolveOrderedChannels({ channels, localChannelOrder })
  const firstEnabledWs = orderedEnabled.find(entry => isWsLinkDial(entry.dial))
  if (firstEnabledWs && isWsLinkDial(firstEnabledWs.dial)) return firstEnabledWs.dial.url
  const anyWs = channels.find(entry => isWsLinkDial(entry.dial))
  if (anyWs && isWsLinkDial(anyWs.dial)) return anyWs.dial.url
  return ''
}

function hydrateChannels(computer: StoredComputer): StoredChannelEntry[] {
  if (Array.isArray(computer.channels) && computer.channels.length > 0) {
    return computer.channels.map(ch => ({ ...ch }))
  }
  if (typeof computer.server === 'string' && computer.server.length > 0) {
    const legacy = synthesizeLegacyChannel(computer.server)
    if (computer.device === 'browser') {
      return [{ ...legacy, capabilities: { ...legacy.capabilities, webRemote: true } }]
    }
    return [legacy]
  }
  return []
}

async function saveComputerList(list: ComputerList): Promise<void> {
  await SecureStore.setItemAsync(COMPUTERS, JSON.stringify(list), LOCAL)
}

async function mutateComputer(
  hostDeviceId: string,
  updater: (computer: StoredComputer) => StoredComputer | undefined,
): Promise<StoredComputer | undefined> {
  return withComputersLock(async () => {
    const list = await listComputersUnlocked()
    const index = list.computers.findIndex(item => item.hostDeviceId === hostDeviceId)
    if (index === -1) return undefined
    const current = list.computers[index]!
    const next = updater(current)
    if (next === undefined) return current
    list.computers = list.computers.map((item, idx) => (idx === index ? next : item))
    await saveComputerList(list)
    return next
  })
}

export async function loadIdentityWithMeta(): Promise<{ identity: PhoneIdentity; existed: boolean }> {
  const saved = await read(IDENTITY)
  if (validIdentity(saved)) return { identity: saved, existed: true }
  const keys = generateKeyPair()
  const identity = { deviceId: deviceIdFor(keys.publicKey), ...keys, accessToken: randomToken() }
  await SecureStore.setItemAsync(IDENTITY, JSON.stringify(identity), LOCAL)
  return { identity, existed: false }
}

export async function loadIdentity(): Promise<PhoneIdentity> {
  return (await loadIdentityWithMeta()).identity
}

// The computer list is the one record of paired computers; the active one is
// the one the app links to.
export async function loadComputer(): Promise<SavedComputer | undefined> {
  const { activeId, computers } = await listComputers()
  return computers.find(item => item.hostDeviceId === activeId) ?? computers[0]
}

async function readLegacy(): Promise<SavedComputer | undefined> {
  const single = await read(COMPUTER) as Partial<SavedComputer> | undefined
  if (typeof single?.server !== 'string' || typeof single.hostDeviceId !== 'string' || typeof single.hostKey !== 'string') return undefined
  return { server: single.server, hostDeviceId: single.hostDeviceId, hostKey: single.hostKey, name: single.name ?? '' }
}

async function listComputersUnlocked(): Promise<ComputerList> {
  const saved = await read(COMPUTERS) as ComputerList | undefined
  if (saved !== undefined && Array.isArray(saved.computers)) return saved
  const single = await readLegacy()
  const list: ComputerList = single === undefined
    ? { activeId: null, computers: [] }
    : { activeId: single.hostDeviceId, computers: [{ ...single, addedAt: Date.now() }] }
  await saveComputerList(list)
  await SecureStore.deleteItemAsync(COMPUTER, LOCAL)
  return list
}

// The older single-computer key migrates into the list on first read.
export async function listComputers(): Promise<ComputerList> {
  return withComputersLock(() => listComputersUnlocked())
}

export async function addComputer(
  offer: PairingOffer,
  syncedChannels?: readonly ChannelEndpointDescriptor[],
  syncVersion?: number,
): Promise<SavedComputer> {
  return withComputersLock(async () => {
    const list = await listComputersUnlocked()
    const known = list.computers.find(item => item.hostDeviceId === offer.hostDeviceId)
    const incomingHost: readonly ChannelEndpointDescriptor[] =
      syncedChannels !== undefined && syncedChannels.length > 0
        ? syncedChannels
        : pairingOfferToChannels(offer)

    let computer: StoredComputer
    if (known === undefined) {
      const merged = incomingHost.length > 0
        ? mergeHostChannels({ server: offer.server }, incomingHost, {
          ...(syncVersion !== undefined ? { version: syncVersion } : {}),
        })
        : undefined
      computer = {
        server: merged?.server || offer.server,
        hostDeviceId: offer.hostDeviceId,
        hostKey: offer.hostKey,
        name: offer.name,
        ...(offer.device !== undefined ? { device: offer.device } : {}),
        ...(merged !== undefined && merged.channels.length > 0 ? { channels: merged.channels } : {}),
        ...(merged?.channelSyncVersion !== undefined ? { channelSyncVersion: merged.channelSyncVersion } : {}),
        addedAt: Date.now(),
      }
    } else if (known.hostKey === offer.hostKey) {
      // Re-pairing the same host with unchanged identity key preserves local channels,
      // local ordering, and matching host-channel overrides while merging fresh host channels.
      // When post-pair link-channels RPC timed out (syncedChannels === undefined) and we
      // already hold a synced host channel list, keep those synced channels intact instead
      // of overwriting them with temporary pair-primary/pair-alt-* IDs (still appending any
      // brand-new offer URL not yet present so the newly paired endpoint stays dialable).
      const hasSyncedHostChannels = syncedChannels === undefined
        && known.channelSyncVersion !== undefined
        && Array.isArray(known.channels)
        && known.channels.some(entry => entry.source === 'host')
      if (hasSyncedHostChannels) {
        const preserved: StoredChannelEntry[] = (known.channels ?? []).map(ch => ({ ...ch }))
        const existingIds = new Set(preserved.map(ch => ch.id))
        const existingWsUrls = new Set(
          preserved
            .map(ch => (isWsLinkDial(ch.dial) ? ch.dial.url : undefined))
            .filter((url): url is string => typeof url === 'string' && url.length > 0),
        )
        for (const candidate of pairingOfferToChannels(offer)) {
          if (preserved.length >= 12) break
          if (existingIds.has(candidate.id)) continue
          if (isWsLinkDial(candidate.dial) && existingWsUrls.has(candidate.dial.url)) continue
          preserved.push({ ...candidate, source: 'host' })
          existingIds.add(candidate.id)
          if (isWsLinkDial(candidate.dial)) existingWsUrls.add(candidate.dial.url)
        }
        computer = {
          server: projectPrimaryServer(preserved, known.localChannelOrder) || offer.server,
          hostDeviceId: offer.hostDeviceId,
          hostKey: offer.hostKey,
          name: offer.name,
          ...(offer.device !== undefined ? { device: offer.device } : (known.device !== undefined ? { device: known.device } : {})),
          channels: preserved,
          ...(known.localChannelOrder !== undefined && known.localChannelOrder.length > 0
            ? { localChannelOrder: [...known.localChannelOrder] }
            : {}),
          channelSyncVersion: known.channelSyncVersion,
          ...(known.lastGoodChannel !== undefined ? { lastGoodChannel: known.lastGoodChannel } : {}),
          addedAt: known.addedAt,
        }
      } else {
        const merged = mergeHostChannels(
          {
            server: offer.server || known.server,
            channels: known.channels,
            localChannelOrder: known.localChannelOrder,
            channelSyncVersion: known.channelSyncVersion,
          },
          incomingHost,
          { ...(syncVersion !== undefined ? { version: syncVersion } : {}) },
        )
        const liveIds = new Set(merged.channels.map(ch => ch.id))
        const preservedLastGood = known.lastGoodChannel !== undefined && liveIds.has(known.lastGoodChannel.id)
          ? known.lastGoodChannel
          : undefined
        computer = {
          server: merged.server || offer.server,
          hostDeviceId: offer.hostDeviceId,
          hostKey: offer.hostKey,
          name: offer.name,
          ...(offer.device !== undefined ? { device: offer.device } : (known.device !== undefined ? { device: known.device } : {})),
          channels: merged.channels,
          ...(merged.localChannelOrder !== undefined && merged.localChannelOrder.length > 0
            ? { localChannelOrder: merged.localChannelOrder }
            : {}),
          ...(merged.channelSyncVersion !== undefined ? { channelSyncVersion: merged.channelSyncVersion } : {}),
          ...(preservedLastGood !== undefined ? { lastGoodChannel: preservedLastGood } : {}),
          addedAt: known.addedAt,
        }
      }
    } else {
      // Host identity key rotated (e.g. reinstall): preserve user-defined local channels
      // (ADB/Companion bridges), replace all host channels, and reset sync version + fast-path hint.
      const localOnly = (known.channels ?? []).filter(entry => entry.source === 'local')
      const merged = mergeHostChannels(
        {
          server: offer.server,
          channels: localOnly,
          localChannelOrder: known.localChannelOrder,
        },
        incomingHost,
        { version: 0 },
      )
      computer = {
        server: merged.server || offer.server,
        hostDeviceId: offer.hostDeviceId,
        hostKey: offer.hostKey,
        name: offer.name,
        ...(offer.device !== undefined ? { device: offer.device } : {}),
        channels: merged.channels,
        ...(merged.localChannelOrder !== undefined && merged.localChannelOrder.length > 0
          ? { localChannelOrder: merged.localChannelOrder }
          : {}),
        channelSyncVersion: 0,
        addedAt: known.addedAt,
      }
    }

    list.computers = known === undefined
      ? [...list.computers, computer]
      : list.computers.map(item => (item === known ? computer : item))
    list.activeId = computer.hostDeviceId
    await saveComputerList(list)
    return computer
  })
}

export async function mergeAndSaveHostChannels(
  hostDeviceId: string,
  incoming: readonly unknown[],
  version?: number,
): Promise<StoredComputer | undefined> {
  return mutateComputer(hostDeviceId, current => {
    if (
      typeof version === 'number'
      && typeof current.channelSyncVersion === 'number'
      && version < current.channelSyncVersion
    ) {
      return undefined
    }
    const merged = mergeHostChannels(
      {
        server: current.server,
        channels: current.channels,
        localChannelOrder: current.localChannelOrder,
        channelSyncVersion: current.channelSyncVersion,
      },
      incoming,
      { ...(typeof version === 'number' ? { version } : {}) },
    )
    const liveIds = new Set(merged.channels.map(ch => ch.id))
    const lastGoodChannel = current.lastGoodChannel !== undefined && liveIds.has(current.lastGoodChannel.id)
      ? current.lastGoodChannel
      : undefined
    const next: StoredComputer = {
      ...current,
      server: merged.server,
      channels: merged.channels,
      ...(merged.localChannelOrder !== undefined && merged.localChannelOrder.length > 0
        ? { localChannelOrder: merged.localChannelOrder }
        : {}),
      ...(merged.channelSyncVersion !== undefined ? { channelSyncVersion: merged.channelSyncVersion } : {}),
    }
    if (merged.localChannelOrder === undefined || merged.localChannelOrder.length === 0) {
      delete next.localChannelOrder
    }
    if (lastGoodChannel !== undefined) next.lastGoodChannel = lastGoodChannel
    else delete next.lastGoodChannel
    return next
  })
}

export async function recordChannelAttempt(
  hostDeviceId: string,
  channelId: string,
  attempt: ChannelAttemptSummary,
): Promise<StoredComputer | undefined> {
  return mutateComputer(hostDeviceId, current => {
    const base = hydrateChannels(current)
    const idx = base.findIndex(ch => ch.id === channelId)
    if (idx === -1) return undefined
    const cleanedAttempt: ChannelAttemptSummary = {
      at: attempt.at,
      ok: attempt.ok,
      ...(attempt.code !== undefined ? { code: attempt.code } : {}),
      ...(attempt.rttMs !== undefined ? { rttMs: attempt.rttMs } : {}),
    }
    const nextChannels = base.map((ch, i) => (i === idx ? { ...ch, lastAttempt: cleanedAttempt } : ch))
    return { ...current, channels: nextChannels }
  })
}

export async function recordLastGoodChannel(
  hostDeviceId: string,
  channelId: string,
  at = Date.now(),
): Promise<StoredComputer | undefined> {
  return mutateComputer(hostDeviceId, current => {
    const base = current.channels
    if (Array.isArray(base) && base.length > 0 && !base.some(ch => ch.id === channelId)) {
      return undefined
    }
    if (!Array.isArray(base) && channelId !== LEGACY_CHANNEL_ID) {
      return undefined
    }
    return { ...current, lastGoodChannel: { id: channelId, at } }
  })
}

export async function setLocalChannelOrder(
  hostDeviceId: string,
  order: readonly string[],
): Promise<StoredComputer | undefined> {
  return mutateComputer(hostDeviceId, current => {
    const channels = hydrateChannels(current)
    const liveIds = new Set(channels.map(ch => ch.id))
    const cleaned: string[] = []
    const seen = new Set<string>()
    for (const id of order) {
      if (typeof id !== 'string' || seen.has(id) || !liveIds.has(id)) continue
      seen.add(id)
      cleaned.push(id)
    }
    const nextOrder = cleaned.length > 0 ? cleaned : undefined
    const next: StoredComputer = {
      ...current,
      channels,
      server: projectPrimaryServer(channels, nextOrder),
    }
    if (nextOrder !== undefined) next.localChannelOrder = nextOrder
    else delete next.localChannelOrder
    return next
  })
}

export async function setChannelLocalEnabled(
  hostDeviceId: string,
  channelId: string,
  enabled: boolean,
): Promise<StoredComputer | undefined> {
  return mutateComputer(hostDeviceId, current => {
    const channels = hydrateChannels(current)
    const idx = channels.findIndex(ch => ch.id === channelId)
    if (idx === -1) return undefined
    const nextChannels = channels.map((ch, i) => (i === idx ? { ...ch, localEnabled: enabled } : ch))
    return {
      ...current,
      channels: nextChannels,
      server: projectPrimaryServer(nextChannels, current.localChannelOrder),
    }
  })
}

export async function upsertLocalChannel(
  hostDeviceId: string,
  channel: LocalChannelInput,
): Promise<StoredComputer | undefined> {
  const sanitized = sanitizeChannelDescriptor(channel, { allowLoopback: true })
  if (sanitized === null) {
    throw Object.assign(new Error('Invalid local channel descriptor.'), { code: 'INVALID_CHANNEL_CONFIG' })
  }
  return mutateComputer(hostDeviceId, current => {
    const channels = hydrateChannels(current)
    const existingIdx = channels.findIndex(ch => ch.id === sanitized.id)
    if (existingIdx !== -1 && channels[existingIdx]!.source === 'host') {
      throw Object.assign(new Error('Channel ID conflicts with a host-managed channel.'), { code: 'CHANNEL_ID_CONFLICT' })
    }
    const prev = existingIdx !== -1 ? channels[existingIdx]! : undefined
    const localEnabled = channel.localEnabled ?? prev?.localEnabled
    const lastAttempt = channel.lastAttempt ?? prev?.lastAttempt
    const entry: StoredChannelEntry = {
      ...sanitized,
      source: 'local',
      ...(localEnabled !== undefined ? { localEnabled } : {}),
      ...(lastAttempt !== undefined ? { lastAttempt } : {}),
    }
    const nextChannels = existingIdx !== -1
      ? channels.map((ch, idx) => (idx === existingIdx ? entry : ch))
      : [...channels, entry]
    return {
      ...current,
      channels: nextChannels,
      server: projectPrimaryServer(nextChannels, current.localChannelOrder),
    }
  })
}

export async function removeLocalChannel(
  hostDeviceId: string,
  channelId: string,
): Promise<StoredComputer | undefined> {
  return mutateComputer(hostDeviceId, current => {
    if (!Array.isArray(current.channels) || current.channels.length === 0) return undefined
    const target = current.channels.find(ch => ch.id === channelId)
    if (target === undefined || target.source !== 'local') return undefined
    const nextChannels = current.channels.filter(ch => !(ch.id === channelId && ch.source === 'local'))
    const nextOrder = current.localChannelOrder?.filter(id => id !== channelId)
    const next: StoredComputer = {
      ...current,
      channels: nextChannels,
      server: projectPrimaryServer(nextChannels, nextOrder),
    }
    if (nextOrder !== undefined && nextOrder.length > 0) next.localChannelOrder = nextOrder
    else delete next.localChannelOrder
    if (current.lastGoodChannel?.id === channelId) delete next.lastGoodChannel
    return next
  })
}

export async function setActiveComputer(hostDeviceId: string): Promise<void> {
  await withComputersLock(async () => {
    const list = await listComputersUnlocked()
    list.activeId = hostDeviceId
    await saveComputerList(list)
  })
}

export async function removeComputer(hostDeviceId: string): Promise<StoredComputer[]> {
  return withComputersLock(async () => {
    const list = await listComputersUnlocked()
    list.computers = list.computers.filter(item => item.hostDeviceId !== hostDeviceId)
    if (list.activeId === hostDeviceId) list.activeId = list.computers[0]?.hostDeviceId ?? null
    await saveComputerList(list)
    return list.computers
  })
}

export async function readPrefs(): Promise<Record<string, string>> {
  if (prefsCache !== null) return prefsCache
  prefsCache = (await read(PREFS) as Record<string, string> | undefined) ?? {}
  return prefsCache
}
let prefsCache: Record<string, string> | null = null
export function peekPrefs(): Record<string, string> | null { return prefsCache }
const prefListeners = new Set<() => void>()
export function onPrefsChange(listener: () => void): () => void {
  prefListeners.add(listener)
  return () => prefListeners.delete(listener)
}
export async function writePrefs(patch: Record<string, string>): Promise<void> {
  prefsCache = { ...(await readPrefs()), ...patch }
  await SecureStore.setItemAsync(PREFS, JSON.stringify(prefsCache), LOCAL)
  prefListeners.forEach(listener => listener())
}
