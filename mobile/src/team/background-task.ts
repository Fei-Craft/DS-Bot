import { AppState, Platform } from 'react-native'
import {
  AggregateDialError,
  classifyDialError,
  hasDialableChannel,
  isRelayCapacityError,
  openPushEnvelope,
  parsePushEnvelope,
  type ChannelAttemptRecord,
  type ChannelEndpointDescriptor,
  type DialResult,
  type RpcClient,
} from '../../../link/src/index.ts'
import { clientChannelRegistry } from '../channels/registry.ts'
import { buildClientPlatformHooks, callBot, openLink, type TeamState } from '../connection.ts'
import {
  listComputers,
  loadComputer,
  loadIdentity,
  mergeAndSaveHostChannels,
  readPrefs,
  recordChannelAttempt,
  recordLastGoodChannel,
  type PhoneIdentity,
  type SavedComputer,
} from '../store.ts'
import { resolvedLang, setLang, t } from '../ui/i18n.ts'
import { createChannelUpgradeCoordinator, type ChannelUpgradeCoordinator } from './channel-upgrade.ts'
import { hasActiveTransferHolds } from './transfer-hold.ts'
import {
  emptyLiveActivitySnapshot,
  reduceLiveActivity,
  type LiveActivitySnapshot,
} from './live-activity.ts'
import { clearNativeLiveActivity, updateNativeLiveActivity } from './live-activity-native'
import { mergeTeamState } from './mark-state.ts'
import { onNetworkChange } from './network-state'
import { createNoticeCursor, type NoticeCursorAnswer } from './notices.ts'
import { loadNoticeCursor, saveNoticeCursor } from './notice-cursor-store.ts'
import { deliverSystemNotice, isForegroundLinkOnline } from './notification-bridge.ts'
import { readNotifyPrefsFromRecord, type NoticeEntry } from './notifications.ts'
import { onStopKeepalive, updateBackgroundStatusText } from './notifications-native'

const DEMO = process.env.EXPO_PUBLIC_DSB_DEMO === '1'
export const BG_LIVE_DEBOUNCE_MS = 800
export const PERIODIC_SYNC_HINT_TTL_MS = 6 * 3_600_000
export const KEEPALIVE_BACKOFF_STEPS_MS = [2_000, 4_000, 8_000, 15_000, 30_000] as const
const BG_RATE_LIMIT_RETRY_MS = 15_000
const NETWORK_OFFLINE_PROBE_MS = 3_000
const CHANNEL_COOLDOWN_CODES = new Set(['RATE_LIMITED', 'SERVER_FULL', 'HOST_BUSY', 'SLOW_CONSUMER'])

function terminalBackgroundStatusText(code: string): string {
  if (code === 'NOT_PAIRED' || code === 'PAIRING_REJECTED' || code === 'DEVICE_REVOKED') {
    return t('The computer did not accept this phone. Show a new QR code on the computer and scan it again.')
  }
  if (code === 'PEER_IDENTITY_MISMATCH') {
    return t('The computer identity key did not match. Connection blocked for your security. Verify the computer and pair again if it was reinstalled.')
  }
  return t('Not connected')
}

/** Exponential keepalive backoff (`2s -> 4s -> 8s -> 15s -> 30s`) with +0..20% jitter. */
export function keepaliveBackoffMs(step: number, random: () => number = Math.random): number {
  const index = Math.min(Math.max(0, Math.trunc(step)), KEEPALIVE_BACKOFF_STEPS_MS.length - 1)
  const base = KEEPALIVE_BACKOFF_STEPS_MS[index]!
  const factor = Math.min(1, Math.max(0, random()))
  return Math.round(base * (1 + factor * 0.2))
}

function unwrapDial(raw: DialResult | RpcClient): {
  client: RpcClient
  channel: ChannelEndpointDescriptor | null
  attempts: readonly ChannelAttemptRecord[]
} {
  if (raw && typeof raw === 'object' && 'client' in raw && raw.client !== undefined) {
    return {
      client: raw.client,
      channel: raw.channel ?? null,
      attempts: Array.isArray(raw.attempts) ? raw.attempts : [],
    }
  }
  return { client: raw as RpcClient, channel: null, attempts: [] }
}

function recordBgAttempts(
  hostDeviceId: string,
  attempts: readonly ChannelAttemptRecord[],
  cooldowns?: Map<string, number>,
): void {
  const now = Date.now()
  for (const attempt of attempts) {
    if (attempt.outcome === 'connected') {
      cooldowns?.delete(attempt.channelId)
      void recordChannelAttempt(hostDeviceId, attempt.channelId, {
        at: now,
        ok: true,
        rttMs: attempt.durationMs,
      }).catch(() => {})
    } else if (attempt.outcome === 'failed' || attempt.outcome === 'terminal') {
      if (attempt.code !== undefined && CHANNEL_COOLDOWN_CODES.has(attempt.code)) {
        cooldowns?.set(attempt.channelId, now + BG_RATE_LIMIT_RETRY_MS)
      }
      void recordChannelAttempt(hostDeviceId, attempt.channelId, {
        at: now,
        ok: false,
        code: attempt.code,
        rttMs: attempt.durationMs,
      }).catch(() => {})
    }
  }
}

export interface BackgroundTaskParams {
  kind?: 'push' | 'sync' | 'keepalive'
  rawPayload?: string
}

async function applyStoredLanguage(): Promise<void> {
  const prefs = await readPrefs().catch(() => ({} as Record<string, string>))
  const lang = prefs.lang === 'zh' || prefs.lang === 'en' ? prefs.lang : 'system'
  setLang(lang)
}

async function handlePushWakeup(rawPayload?: string): Promise<void> {
  if (!rawPayload) return
  const envelope = parsePushEnvelope(rawPayload)
  if (envelope === null) return
  const [identity, { computers }] = await Promise.all([loadIdentity(), listComputers()])
  const computer = computers.find(item => item.hostDeviceId === envelope.h)
  if (computer === undefined || !computer.hostKey) return
  // Verifies both E2E confidentiality and host static-key sender authentication.
  const opened = openPushEnvelope(identity.privateKey, identity.publicKey, computer.hostKey, envelope)
  await deliverSystemNotice(opened.payload.notice, {
    hostId: opened.hostDeviceId,
    hostName: opened.payload.hostName || computer.name,
    boot: opened.payload.boot,
    appActive: false,
    dedupe: true,
  })
}

let syncAbort: AbortController | null = null

export function stopBackgroundSync(): void {
  syncAbort?.abort()
  syncAbort = null
}

async function handlePeriodicSync(): Promise<void> {
  if (DEMO) return
  // Never open a second socket with the same phone identity while keepalive or UI link is active.
  if (keepaliveAbort !== null || isForegroundLinkOnline() || AppState.currentState === 'active') return
  stopBackgroundSync()
  const controller = new AbortController()
  syncAbort = controller
  const signal = controller.signal
  const shouldYield = () => signal.aborted || keepaliveAbort !== null || isForegroundLinkOnline() || AppState.currentState === 'active'
  try {
    const prefs = readNotifyPrefsFromRecord(await readPrefs().catch(() => ({} as Record<string, string>)))
    if (shouldYield() || !prefs.enabled || prefs.bgMode === 'off') return
    const [identity, computer] = await Promise.all([loadIdentity(), loadComputer()])
    if (shouldYield() || computer === undefined || !hasDialableChannel(computer, clientChannelRegistry, 'android')) return

    const fastPathHintChannelId = computer.lastGoodChannel !== undefined
      && (Date.now() - computer.lastGoodChannel.at) < PERIODIC_SYNC_HINT_TTL_MS
      ? computer.lastGoodChannel.id
      : undefined
    const dialed = unwrapDial(await openLink(computer, identity, undefined, {
      profile: 'periodic-sync',
      signal,
      ...(fastPathHintChannelId !== undefined ? { fastPathHintChannelId } : {}),
    }))
    const client = dialed.client
    if (dialed.attempts.length > 0) recordBgAttempts(computer.hostDeviceId, dialed.attempts)
    if (dialed.channel !== null) {
      void recordLastGoodChannel(computer.hostDeviceId, dialed.channel.id).catch(() => {})
    }
    // Intentionally skip `link-channels` fetch in periodic sync so total work stays well
    // within Android's 25 s DsBotSyncJobService deadline (14 s dial cap + >= 11 s for notices).
    const bufferedLive: NoticeEntry[] = []
    const offEvent = client.onEvent(({ event, data }: { event: string; data: unknown }) => {
      if (shouldYield() || event !== 'notice') return
      bufferedLive.push(data as NoticeEntry)
    })
    const onAbort = () => { void client.close().catch(() => {}) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (shouldYield()) return
      const hello = await callBot<{ api: number | null; boot: string; seq: number }>(client, 'hello', {})
      if (shouldYield() || hello.api === null) return
      const saved = await loadNoticeCursor(computer.hostDeviceId)
      if (shouldYield()) return
      if (saved === null) {
        // First sync seeds the watermark so historical notices do not flood the phone,
        // then delivers any live notice emitted while this sync tunnel was open.
        await saveNoticeCursor(computer.hostDeviceId, hello.boot, hello.seq)
        const cursor = createNoticeCursor()
        cursor.connect(hello)
        while (bufferedLive.length > 0 && !shouldYield()) {
          const entry = bufferedLive.shift()!
          if (!cursor.acceptLive(hello.boot, entry)) continue
          await deliverSystemNotice(entry, {
            hostId: computer.hostDeviceId,
            hostName: computer.name,
            boot: hello.boot,
            appActive: false,
            dedupe: true,
          })
        }
        return
      }
      const answer = await callBot<NoticeCursorAnswer>(client, 'notices', { boot: saved.boot, since: saved.seq })
      if (shouldYield()) return
      const nextBoot = typeof answer.boot === 'string' && answer.boot.length > 0 ? answer.boot : hello.boot
      const cursor = createNoticeCursor()
      cursor.connect({ boot: saved.boot, seq: saved.seq })
      const { sameBoot } = cursor.connect(hello)
      // Keep the sync tunnel open until the fetched batch finishes posting so the host
      // does not emit a newer UnifiedPush that advances recordNoticeSeen past undelivered items,
      // and drain any live notices emitted over this tunnel before closing.
      const list = Array.isArray(answer.notices) ? (answer.notices as NoticeEntry[]) : []
      for (const entry of list) {
        if (shouldYield()) return
        await deliverSystemNotice(entry, {
          hostId: computer.hostDeviceId,
          hostName: computer.name,
          boot: nextBoot,
          appActive: false,
          dedupe: true,
        })
      }
      if (shouldYield()) return
      cursor.acceptCatchUp(hello.boot, sameBoot, answer)
      const finalSeq = typeof answer.seq === 'number' ? answer.seq : hello.seq
      await saveNoticeCursor(computer.hostDeviceId, nextBoot, finalSeq)
      while (bufferedLive.length > 0 && !shouldYield()) {
        const entry = bufferedLive.shift()!
        if (!cursor.acceptLive(nextBoot, entry)) continue
        await deliverSystemNotice(entry, {
          hostId: computer.hostDeviceId,
          hostName: computer.name,
          boot: nextBoot,
          appActive: false,
          dedupe: true,
        })
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      offEvent()
      await client.close().catch(() => {})
    }
  } finally {
    if (syncAbort === controller) syncAbort = null
  }
}

let keepaliveAbort: AbortController | null = null
let stopSubAttached = false

export function stopHeadlessKeepalive(): void {
  keepaliveAbort?.abort()
  keepaliveAbort = null
}

function ensureStopListener(): void {
  if (stopSubAttached || Platform.OS !== 'android') return
  stopSubAttached = true
  onStopKeepalive(() => stopHeadlessKeepalive())
}

async function handleKeepalive(): Promise<void> {
  ensureStopListener()
  stopBackgroundSync()
  stopHeadlessKeepalive()
  const controller = new AbortController()
  keepaliveAbort = controller
  const signal = controller.signal

  let bgLiveSnapshot: LiveActivitySnapshot = emptyLiveActivitySnapshot()
  let bgLastLiveJson: string | null = null
  let bgLivePosted = false
  let bgHostId = ''
  let bgLiveQueue: Promise<unknown> = Promise.resolve()
  const cooldowns = new Map<string, number>()
  let backoffStep = 0
  let liveClient: RpcClient | undefined
  let liveChannel: ChannelEndpointDescriptor | null = null
  let liveComputer: SavedComputer | undefined
  let liveIdentity: PhoneIdentity | undefined
  let liveCatchingUp = false
  let upgrading = false
  let markCurrentClosed: (() => void) | undefined
  let upgradeCoordinator: ChannelUpgradeCoordinator | undefined
  let wakeBackoff: (() => void) | undefined
  let immediateHandover = false
  const createKeepaliveUpgrader = () => createChannelUpgradeCoordinator({
    mode: 'keepalive',
    registry: clientChannelRegistry,
    getPlatform: buildClientPlatformHooks,
    getComputer: () => liveComputer,
    getIdentity: () => liveIdentity,
    getActiveChannel: () => liveChannel,
    dialCooldowns: cooldowns,
    canUpgradeNow: () => !signal.aborted && liveClient !== undefined && !liveCatchingUp && !upgrading,
    onUpgrade: async () => {
      if (signal.aborted || liveClient === undefined || liveCatchingUp || upgrading) return
      if (hasActiveTransferHolds()) return
      upgrading = true
      backoffStep = 0
      const current = liveClient
      const resolveClosedNow = markCurrentClosed
      liveClient = undefined
      liveChannel = null
      await current.close().catch(() => {})
      resolveClosedNow?.()
    },
  })
  // Keep one persistent ConnectivityManager subscription across the entire keepalive loop
  // so retry cycles never churn native NetworkCallbacks or receive sticky initial events.
  const offKeepaliveNetwork = onNetworkChange(snapshot => {
    if (signal.aborted) return
    if (snapshot.online) {
      if (wakeBackoff !== undefined) {
        backoffStep = 0
        wakeBackoff()
        return
      }
      if (liveClient !== undefined) {
        const networkBound = liveChannel === null || (liveChannel.scope !== 'loopback' && liveChannel.scope !== 'local-radio')
        if (networkBound
          && liveChannel?.scope === 'lan'
          && snapshot.known
          && !snapshot.hasWifi
          && !snapshot.hasEthernet
          && (!snapshot.hasVpn || snapshot.hasCellular)) {
          // LAN transport disappeared on handover (e.g. Wi-Fi -> Cellular): close immediately
          // and reset backoff so the loop fails over to WAN without waiting 45s.
          upgradeCoordinator?.cancelPending()
          backoffStep = 0
          immediateHandover = true
          void liveClient.close().catch(() => {})
          return
        }
        // Online network handover (e.g. Wi-Fi <-> Cellular on WAN/VPN): probe promptly
        // so half-open sockets detect death in 3s instead of waiting 45s for watchdog,
        // while also evaluating higher-priority upgrade candidates after stability debounce.
        if (networkBound) liveClient.probe?.(NETWORK_OFFLINE_PROBE_MS)
        upgradeCoordinator?.onNetworkChange(snapshot)
      }
      return
    }
    upgradeCoordinator?.onNetworkChange(snapshot)
    if (liveClient !== undefined) {
      const networkBound = liveChannel === null || (liveChannel.scope !== 'loopback' && liveChannel.scope !== 'local-radio')
      if (networkBound) liveClient.probe?.(NETWORK_OFFLINE_PROBE_MS)
    }
  })
  const enqueueBgLive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = bgLiveQueue.then(fn, fn)
    bgLiveQueue = next.then(() => {}, () => {})
    return next
  }

  try {
    while (!signal.aborted) {
      if (DEMO || isForegroundLinkOnline() || AppState.currentState === 'active') break
      const prefs = readNotifyPrefsFromRecord(await readPrefs().catch(() => ({} as Record<string, string>)))
      if (signal.aborted || !prefs.enabled || prefs.bgMode !== 'instant') break
      const [identity, computer] = await Promise.all([loadIdentity(), loadComputer()])
      if (signal.aborted || computer === undefined || !hasDialableChannel(computer, clientChannelRegistry, 'android')) break

      if (bgHostId !== computer.hostDeviceId) {
        bgHostId = computer.hostDeviceId
        bgLiveSnapshot = emptyLiveActivitySnapshot()
        bgLastLiveJson = null
        cooldowns.clear()
        backoffStep = 0
        upgradeCoordinator?.dispose()
        upgradeCoordinator = createKeepaliveUpgrader()
      } else if (upgradeCoordinator === undefined) {
        upgradeCoordinator = createKeepaliveUpgrader()
      }
      liveComputer = computer
      liveIdentity = identity
      liveCatchingUp = true

      const cursor = createNoticeCursor()
      const saved = await loadNoticeCursor(computer.hostDeviceId)
      if (signal.aborted) break
      if (saved !== null) {
        cursor.connect({ boot: saved.boot, seq: saved.seq })
      }

      let client: RpcClient | undefined
      let activeChannel: ChannelEndpointDescriptor | null = null
      let offClose: (() => void) | undefined
      let offEvent: (() => void) | undefined
      let onAbort: (() => void) | undefined
      let livePollTimer: ReturnType<typeof setTimeout> | null = null
      let liveSettleTimer: ReturnType<typeof setTimeout> | null = null
      let rateLimitedFailure = false
      const clearLiveTimers = () => {
        if (livePollTimer !== null) {
          clearTimeout(livePollTimer)
          livePollTimer = null
        }
        if (liveSettleTimer !== null) {
          clearTimeout(liveSettleTimer)
          liveSettleTimer = null
        }
      }
      try {
        await updateBackgroundStatusText(t('Connecting…'))
        if (signal.aborted) break
        const dialed = unwrapDial(await openLink(computer, identity, undefined, {
          profile: 'keepalive',
          signal,
          cooldowns,
        }))
        client = dialed.client
        activeChannel = dialed.channel
        liveClient = client
        liveChannel = activeChannel
        if (dialed.attempts.length > 0) recordBgAttempts(computer.hostDeviceId, dialed.attempts, cooldowns)
        upgradeCoordinator?.recordCutoverOutcome(dialed.channel?.id ?? null, dialed.attempts)
        if (dialed.channel !== null) {
          void recordLastGoodChannel(computer.hostDeviceId, dialed.channel.id).catch(() => {})
        }

        // Bind close, abort, and event listeners immediately after openLink() so an early
        // socket drop or stopKeepalive signal during hello/notices can never leave await closed hung.
        let resolveClosed!: () => void
        const closed = new Promise<void>(resolve => { resolveClosed = resolve })
        let socketClosed = false
        const markClosed = () => {
          if (socketClosed) return
          socketClosed = true
          if (!upgrading) upgradeCoordinator?.cancelPending()
          if (liveClient === client) {
            liveClient = undefined
            liveChannel = null
          }
          if (markCurrentClosed === markClosed) markCurrentClosed = undefined
          resolveClosed()
        }
        markCurrentClosed = markClosed
        onAbort = () => {
          markClosed()
          void client?.close().catch(() => {})
        }
        offClose = client.onClose(markClosed)
        if (signal.aborted) {
          onAbort()
          break
        }
        signal.addEventListener('abort', onAbort, { once: true })

        let catchingUp = true
        let activeBoot = ''
        const bufferedLive: NoticeEntry[] = []

        let bgTeam: TeamState | null = null
        let bgRevision = -1
        let bgLiveKey: string | undefined
        let statePolling = false
        let statePollAgain = false

        const pushBgLiveActivity = (force = false): Promise<void> => enqueueBgLive(async () => {
          if (signal.aborted || socketClosed) return
          const latestPrefs = readNotifyPrefsFromRecord(await readPrefs().catch(() => ({} as Record<string, string>)))
          if (signal.aborted || socketClosed) return
          if (!latestPrefs.enabled || !latestPrefs.liveActivity) {
            if (bgLivePosted) {
              bgLivePosted = false
              bgLastLiveJson = null
              bgLiveSnapshot = emptyLiveActivitySnapshot()
              await clearNativeLiveActivity().catch(() => {})
            }
            return
          }
          const result = reduceLiveActivity(bgTeam, {
            hostId: computer.hostDeviceId,
            prefs: latestPrefs,
            locale: resolvedLang(),
            isForeground: false,
            activeChat: null,
            prevSnapshot: bgLiveSnapshot,
            nowMs: Date.now(),
          })
          bgLiveSnapshot = result.nextSnapshot
          if (liveSettleTimer !== null) {
            clearTimeout(liveSettleTimer)
            liveSettleTimer = null
          }
          if (result.settleDelayMs !== undefined && result.settleDelayMs > 0) {
            liveSettleTimer = setTimeout(() => {
              liveSettleTimer = null
              void pushBgLiveActivity()
            }, result.settleDelayMs + 50)
          }
          const nextJson = JSON.stringify(result.payload)
          if (!force && nextJson === bgLastLiveJson) return
          bgLastLiveJson = nextJson
          bgLivePosted = result.payload.active
          const outgoing = force ? { ...result.payload, forceRefresh: true } : result.payload
          await updateNativeLiveActivity(outgoing).catch(() => {})
        })

        const pollBgState = async (): Promise<void> => {
          const activeClient = client
          if (signal.aborted || socketClosed || activeClient === undefined) return
          if (statePolling) {
            statePollAgain = true
            return
          }
          statePolling = true
          try {
            const latestPrefs = readNotifyPrefsFromRecord(await readPrefs().catch(() => ({} as Record<string, string>)))
            if (signal.aborted || socketClosed || !latestPrefs.enabled || !latestPrefs.liveActivity) {
              if (!latestPrefs.enabled || !latestPrefs.liveActivity) {
                await pushBgLiveActivity()
              }
              return
            }
            const next = await callBot<TeamState>(activeClient, 'state', {
              since: bgRevision,
              avatars: 'ref',
              live: bgLiveKey,
            }).catch(() => null)
            if (signal.aborted || socketClosed || next === null || typeof next !== 'object') return
            if (!Array.isArray(next.bots) && next.unchanged !== true) return
            if (typeof next.revision === 'number' && next.revision >= bgRevision) {
              bgRevision = next.revision
            }
            if (typeof next.liveKey === 'string') bgLiveKey = next.liveKey
            bgTeam = mergeTeamState(bgTeam, next)
            await pushBgLiveActivity()
          } finally {
            statePolling = false
            if (statePollAgain && !signal.aborted && !socketClosed) {
              statePollAgain = false
              void pollBgState()
            }
          }
        }

        const scheduleBgStatePoll = (delayMs = BG_LIVE_DEBOUNCE_MS) => {
          if (signal.aborted || socketClosed) return
          if (livePollTimer !== null) return
          livePollTimer = setTimeout(() => {
            livePollTimer = null
            void pollBgState()
          }, delayMs)
        }

        const deliverLive = (entry: NoticeEntry) => {
          if (!cursor.acceptLive(activeBoot, entry)) return
          void deliverSystemNotice(entry, {
            hostId: computer.hostDeviceId,
            hostName: computer.name,
            boot: activeBoot,
            appActive: false,
            dedupe: true,
          })
        }

        offEvent = client.onEvent(({ event, data }: { event: string; data: unknown }) => {
          if (signal.aborted || socketClosed) return
          if (event === 'link-channels') {
            if (typeof data === 'object' && data !== null && Array.isArray((data as { channels?: unknown }).channels)) {
              const version = typeof (data as { version?: unknown }).version === 'number'
                ? (data as { version: number }).version
                : undefined
              void mergeAndSaveHostChannels(
                computer.hostDeviceId,
                (data as { channels: unknown[] }).channels,
                version,
              )
                .then(updated => {
                  if (!signal.aborted && updated !== undefined && liveComputer?.hostDeviceId === computer.hostDeviceId) {
                    liveComputer = updated
                  }
                })
                .catch(() => {})
            }
            return
          }
          if (event === 'live' || event === 'revision') {
            if (!catchingUp) scheduleBgStatePoll()
            return
          }
          if (event !== 'notice') return
          const entry = data as NoticeEntry
          if (catchingUp) {
            bufferedLive.push(entry)
            return
          }
          deliverLive(entry)
        })

        const hello = await callBot<{ api: number | null; boot: string; seq: number }>(client, 'hello', {})
        if (signal.aborted || hello.api === null) break
        backoffStep = 0
        if (!socketClosed) {
          activeBoot = hello.boot
          await updateBackgroundStatusText(computer.name ? t('Connected to {name}', { name: computer.name }) : t('Connected'))
          if (signal.aborted) break
        }

        if (!socketClosed) {
          if (saved === null) {
            cursor.connect(hello)
            await saveNoticeCursor(computer.hostDeviceId, hello.boot, hello.seq)
            while (bufferedLive.length > 0 && !signal.aborted) {
              const entry = bufferedLive.shift()!
              if (!cursor.acceptLive(activeBoot, entry)) continue
              await deliverSystemNotice(entry, {
                hostId: computer.hostDeviceId,
                hostName: computer.name,
                boot: activeBoot,
                appActive: false,
                dedupe: true,
              })
            }
            catchingUp = false
          } else {
            const answer = await callBot<NoticeCursorAnswer>(client, 'notices', { boot: saved.boot, since: saved.seq }).catch(() => null)
            if (answer !== null && !signal.aborted) {
              const { sameBoot } = cursor.connect(hello)
              const nextBoot = typeof answer.boot === 'string' && answer.boot.length > 0 ? answer.boot : hello.boot
              activeBoot = nextBoot
              const list = Array.isArray(answer.notices) ? (answer.notices as NoticeEntry[]) : []
              let completedBatch = true
              for (const entry of list) {
                if (signal.aborted) {
                  completedBatch = false
                  break
                }
                await deliverSystemNotice(entry, {
                  hostId: computer.hostDeviceId,
                  hostName: computer.name,
                  boot: nextBoot,
                  appActive: false,
                  dedupe: true,
                })
              }
              if (completedBatch && !signal.aborted) {
                cursor.acceptCatchUp(hello.boot, sameBoot, answer)
                const finalSeq = typeof answer.seq === 'number' ? answer.seq : hello.seq
                await saveNoticeCursor(computer.hostDeviceId, nextBoot, finalSeq)
                while (bufferedLive.length > 0 && !signal.aborted) {
                  const entry = bufferedLive.shift()!
                  if (!cursor.acceptLive(activeBoot, entry)) continue
                  await deliverSystemNotice(entry, {
                    hostId: computer.hostDeviceId,
                    hostName: computer.name,
                    boot: activeBoot,
                    appActive: false,
                    dedupe: true,
                  })
                }
                catchingUp = false
              }
            }
          }

          if (!signal.aborted && !socketClosed && !catchingUp) {
            liveCatchingUp = false
            if (prefs.liveActivity) {
              void pollBgState()
            }
            await closed
          }
          if (!signal.aborted && !upgrading && client.closeReason !== undefined) {
            const closeClass = classifyDialError(client.closeReason, signal.aborted)
            if (closeClass.action === 'TerminalAll') {
              await updateBackgroundStatusText(terminalBackgroundStatusText(closeClass.code)).catch(() => {})
              break
            }
            if (closeClass.action === 'RateLimitedChannel' || isRelayCapacityError(client.closeReason)) {
              rateLimitedFailure = true
            }
          }
        }
      } catch (failure) {
        const failedAttempts = (failure as { attempts?: unknown })?.attempts
        const typedAttempts = Array.isArray(failedAttempts) ? (failedAttempts as ChannelAttemptRecord[]) : undefined
        if (typedAttempts !== undefined && typedAttempts.length > 0) {
          recordBgAttempts(computer.hostDeviceId, typedAttempts, cooldowns)
        }
        upgradeCoordinator?.recordCutoverOutcome(null, typedAttempts)
        const classification = classifyDialError(failure, signal.aborted)
        const isHardTerminal = classification.action === 'TerminalAll'
          && (!(failure instanceof AggregateDialError) || failure.allTerminal)
        const allConfigBlocked = failure instanceof AggregateDialError
          ? failure.allConfigBlocked
          : (failure as { code?: unknown })?.code === 'ANDROID_RELAY_TLS_REQUIRED'
        if (classification.action === 'Aborted' || isHardTerminal || allConfigBlocked) {
          if (!signal.aborted) {
            if (isHardTerminal) {
              await updateBackgroundStatusText(terminalBackgroundStatusText(classification.code)).catch(() => {})
            } else if (allConfigBlocked) {
              const code = (failure as { code?: unknown })?.code
              await updateBackgroundStatusText(
                code === 'ANDROID_RELAY_TLS_REQUIRED'
                  ? t('Use wss:// for the Server. On Android, ws:// is only for private, IPv4 link-local, or loopback addresses on trusted networks.')
                  : t('Not connected'),
              ).catch(() => {})
            }
          }
          break
        }
        if ((failure instanceof AggregateDialError && failure.allRateLimited) || isRelayCapacityError(failure)) {
          rateLimitedFailure = true
        }
        /* backoff before retry */
      } finally {
        clearLiveTimers()
        liveCatchingUp = false
        markCurrentClosed = undefined
        if (!upgrading) upgradeCoordinator?.cancelPending()
        if (liveClient === client) {
          liveClient = undefined
          liveChannel = null
        }
        if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
        offClose?.()
        offEvent?.()
        if (!upgrading || signal.aborted) await client?.close().catch(() => {})
        await bgLiveQueue
      }

      if (signal.aborted) break
      if (upgrading) {
        upgrading = false
        // Opportunistic cutover: reconnect immediately at 0 ms starting from index 0
        // without flashing "Reconnecting…" or sleeping backoff.
        continue
      }
      await updateBackgroundStatusText(t('Reconnecting…'))
      if (signal.aborted) break
      if (immediateHandover && !rateLimitedFailure) {
        immediateHandover = false
        backoffStep = 0
        continue
      }
      immediateHandover = false
      const waitMs = rateLimitedFailure
        ? Math.max(BG_RATE_LIMIT_RETRY_MS, keepaliveBackoffMs(backoffStep))
        : keepaliveBackoffMs(backoffStep)
      backoffStep += 1
      await new Promise<void>(resolve => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          if (wakeBackoff === done) wakeBackoff = undefined
          clearTimeout(timer)
          signal.removeEventListener('abort', done)
          resolve()
        }
        wakeBackoff = done
        const timer = setTimeout(done, waitMs)
        signal.addEventListener('abort', done, { once: true })
      })
    }
  } finally {
    upgradeCoordinator?.dispose()
    upgradeCoordinator = undefined
    wakeBackoff = undefined
    liveClient = undefined
    liveChannel = null
    liveComputer = undefined
    liveIdentity = undefined
    liveCatchingUp = false
    upgrading = false
    markCurrentClosed = undefined
    offKeepaliveNetwork()
    // Clear live island if keepalive exited permanently (e.g. disabled or unpaired),
    // but leave it intact when handing off to the foreground UI.
    await enqueueBgLive(async () => {
      if (bgLivePosted && !isForegroundLinkOnline() && AppState.currentState !== 'active') {
        bgLivePosted = false
        bgLastLiveJson = null
        bgLiveSnapshot = emptyLiveActivitySnapshot()
        await clearNativeLiveActivity().catch(() => {})
      }
    })
    if (keepaliveAbort === controller) keepaliveAbort = null
  }
}

export async function runBackgroundTask(params: BackgroundTaskParams = {}): Promise<void> {
  if (Platform.OS !== 'android') return
  ensureStopListener()
  await applyStoredLanguage()
  try {
    if (params.kind === 'push') {
      await handlePushWakeup(params.rawPayload)
    } else if (params.kind === 'keepalive') {
      await handleKeepalive()
    } else {
      await handlePeriodicSync()
    }
  } catch {
    // Background tasks must never crash the process.
  }
}
