import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { Platform } from 'react-native'
import type { PhoneIdentity, SavedComputer } from '../store.ts'
import { listComputers, onPrefsChange, readPrefs } from '../store.ts'
import * as SecureStore from '../storage'
import type { TeamState } from '../connection.ts'
import { offline, useTeamLink, type TeamLinkHooks } from './link.ts'
import { loadCloudSession, onCloudAuthChange } from './cloud-auth.ts'
import { isOfficialRelayUrl } from './cloud-auth-core.ts'
import { DEFAULT_DSH_SERVER, isDshComputer, loadDshSession, onDshAuthChange } from './dsh-auth.ts'
import { abortHostStagedAttachments, clearAllDraftAttachments, clearHostDraftAttachments, flushAndAwaitHostAborts, flushPendingHostAborts, setHostAbortCall } from '../screens/chat/draft-attachments.ts'
import { clearAllChatDrafts, clearHostDrafts } from '../screens/chat/draft-state.ts'
import { clearAllDraftText } from '../screens/chat/draft-text.ts'
import { loadNoticeCursor, saveNoticeCursor } from './notice-cursor-store.ts'
import { registerHostPushEndpoint, setForegroundLinkDialing, setForegroundLinkOnline, syncBackgroundConnectionSubtitle, syncPushEndpointWithHost, unregisterHostPushEndpoint } from './notification-bridge.ts'
import { readNotifyPrefsFromRecord } from './notifications.ts'
import { onUnifiedPushEvent } from './notifications-native'
import { DEMO_HELLO, useDemoLink } from './demo.ts'

export const DEMO = process.env.EXPO_PUBLIC_DSB_DEMO === '1'

export type BinaryCall = <T = unknown>(
  endpoint: string,
  payload?: unknown,
  binary?: Uint8Array,
  options?: { signal?: AbortSignal },
) => Promise<{ value: T; binary?: Uint8Array }>

export interface TeamCtx {
  team: TeamState | null
  online: boolean
  linked?: boolean
  error: string | null
  authError?: string | null
  call: (endpoint: string, payload?: unknown) => Promise<unknown>
  callBinary?: BinaryCall
  supportsBinary?: boolean
  refresh?: () => void
  computer: SavedComputer | null
  hello?: { api: number | null; capabilities: string[]; boot: string; seq: number } | null
  onFeed?: (handler: (event: string, data: any) => void) => () => void
}

const Ctx = createContext<TeamCtx>({ team: null, online: false, error: null, call: async () => { throw offline() }, computer: null })
export const useTeam = () => useContext(Ctx)

const LAST_CLOUD_ACCOUNT_KEY = 'dsbot.lastCloudAccount'
const LAST_DSH_ACCOUNT_KEY = 'dsbot.lastDshAccount'
const UNKNOWN_CLOUD_ACCOUNT = '__unknown__'
const LOCAL_STORE = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }

// Track the last signed-in cloud account identity (`issuer|userId`) so passive token
// expiry does not wipe unrelated LAN/self-hosted hosts' drafts, while signing into a
// different cloud account — or re-signing in after expiry/unidentified session when
// account identity cannot be verified — wipes all local drafts and outbox rows cleanly.
let lastCloudAccountKey: string | undefined
let cloudAuthExpiredOrUnknown = false
let lastCloudAccountHydrated = false
let hydrateLastCloudAccountPromise: Promise<void> | undefined

// Independently track the last signed-in DSH official-relay account (`serverUrl|account`)
// so DSH auth events never contaminate cloud-auth tracking, passive DSH expiry aborts
// remote staged uploads on DSH hosts, and switching DSH accounts wipes all drafts/outbox.
let lastDshAccountKey: string | undefined
let dshAuthExpiredOrUnknown = false
let lastDshAccountHydrated = false
let hydrateLastDshAccountPromise: Promise<void> | undefined

function cloudAccountKey(session: { issuer?: string; user?: { id?: string | null } | null } | null): string | undefined {
  if (session === null) return undefined
  const uid = typeof session.user?.id === 'string' && session.user.id.trim() !== '' ? session.user.id.trim() : undefined
  if (uid === undefined) return undefined
  const issuer = typeof session.issuer === 'string' && session.issuer.trim() !== ''
    ? session.issuer.trim().replace(/\/+$/, '')
    : ''
  return `${issuer}|${uid}`
}

function dshAccountKey(session: { serverUrl?: string; account?: string | null } | null): string | undefined {
  if (session === null) return undefined
  const account = typeof session.account === 'string' && session.account.trim() !== '' ? session.account.trim() : undefined
  if (account === undefined) return undefined
  const server = typeof session.serverUrl === 'string' && session.serverUrl.trim() !== ''
    ? session.serverUrl.trim().replace(/\/+$/, '')
    : ''
  return `${server}|${account}`
}

function persistLastCloudAccount(value: string): void {
  void SecureStore.setItemAsync(LAST_CLOUD_ACCOUNT_KEY, value, LOCAL_STORE).catch(() => {})
}

function persistLastDshAccount(value: string): void {
  void SecureStore.setItemAsync(LAST_DSH_ACCOUNT_KEY, value, LOCAL_STORE).catch(() => {})
}

async function hydrateLastCloudAccount(): Promise<void> {
  if (lastCloudAccountHydrated) return
  if (hydrateLastCloudAccountPromise === undefined) {
    hydrateLastCloudAccountPromise = SecureStore.getItemAsync(LAST_CLOUD_ACCOUNT_KEY, LOCAL_STORE)
      .then(stored => {
        lastCloudAccountHydrated = true
        if (stored === UNKNOWN_CLOUD_ACCOUNT) {
          cloudAuthExpiredOrUnknown = true
        } else if (typeof stored === 'string' && stored !== '' && lastCloudAccountKey === undefined) {
          lastCloudAccountKey = stored
        }
      })
      .catch(() => {
        lastCloudAccountHydrated = true
      })
      .finally(() => {
        hydrateLastCloudAccountPromise = undefined
      })
  }
  await hydrateLastCloudAccountPromise
}

async function hydrateLastDshAccount(): Promise<void> {
  if (lastDshAccountHydrated) return
  if (hydrateLastDshAccountPromise === undefined) {
    hydrateLastDshAccountPromise = SecureStore.getItemAsync(LAST_DSH_ACCOUNT_KEY, LOCAL_STORE)
      .then(stored => {
        lastDshAccountHydrated = true
        if (stored === UNKNOWN_CLOUD_ACCOUNT) {
          dshAuthExpiredOrUnknown = true
        } else if (typeof stored === 'string' && stored !== '' && lastDshAccountKey === undefined) {
          lastDshAccountKey = stored
        }
      })
      .catch(() => {
        lastDshAccountHydrated = true
      })
      .finally(() => {
        hydrateLastDshAccountPromise = undefined
      })
  }
  await hydrateLastDshAccountPromise
}

export function resetCloudAccountTrackingForTests(): void {
  lastCloudAccountKey = undefined
  cloudAuthExpiredOrUnknown = false
  lastCloudAccountHydrated = false
  hydrateLastCloudAccountPromise = undefined
  lastDshAccountKey = undefined
  dshAuthExpiredOrUnknown = false
  lastDshAccountHydrated = false
  hydrateLastDshAccountPromise = undefined
}

export function TeamProvider({ computer, identity, children }: { computer: SavedComputer; identity: PhoneIdentity; children: ReactNode }) {
  const keepAliveBg = useRef(false)
  const isDshHost = isDshComputer(computer)
  const dshServer = isDshHost ? computer.server : DEFAULT_DSH_SERVER
  useEffect(() => {
    void hydrateLastCloudAccount().then(() => loadCloudSession()).then(session => {
      if (session === null) return
      const key = cloudAccountKey(session)
      if (key !== undefined) {
        if (lastCloudAccountKey === undefined) {
          lastCloudAccountKey = key
          persistLastCloudAccount(key)
        }
      } else {
        cloudAuthExpiredOrUnknown = true
        if (lastCloudAccountKey === undefined) persistLastCloudAccount(UNKNOWN_CLOUD_ACCOUNT)
      }
    }).catch(() => {})
  }, [])
  useEffect(() => {
    void hydrateLastDshAccount().then(() => loadDshSession(dshServer)).then(session => {
      if (session === null) return
      const key = dshAccountKey(session)
      if (key !== undefined) {
        if (lastDshAccountKey === undefined) {
          lastDshAccountKey = key
          persistLastDshAccount(key)
        }
      } else {
        dshAuthExpiredOrUnknown = true
        if (lastDshAccountKey === undefined) persistLastDshAccount(UNKNOWN_CLOUD_ACCOUNT)
      }
    }).catch(() => {})
  }, [dshServer])
  useEffect(() => {
    if (Platform.OS !== 'android') return
    const sync = () => void readPrefs().then(prefs => {
      const parsed = readNotifyPrefsFromRecord(prefs)
      keepAliveBg.current = parsed.enabled && parsed.bgMode === 'instant'
    }).catch(() => {})
    sync()
    return onPrefsChange(sync)
  }, [])
  const hooks = useMemo<TeamLinkHooks>(() => ({
    keepAliveInBackground: () => Platform.OS === 'web' || keepAliveBg.current,
    subscribeCloudAuth: (listener) => {
      const offCloud = onCloudAuthChange(() => listener('cloud'))
      const offDsh = onDshAuthChange(() => listener('dsh'))
      return () => { offCloud(); offDsh() }
    },
    onDialState: (dialing) => {
      setForegroundLinkDialing(computer.hostDeviceId, dialing)
    },
    onConnected: (hello, rawCall) => {
      setForegroundLinkOnline(computer.hostDeviceId, true)
      void syncBackgroundConnectionSubtitle(true, computer.name)
      void syncPushEndpointWithHost(computer.hostDeviceId, rawCall, hello.capabilities)
      setHostAbortCall(computer.hostDeviceId, rawCall)
      void flushPendingHostAborts(computer.hostDeviceId, rawCall)
    },
    onDisconnected: () => {
      setHostAbortCall(computer.hostDeviceId, undefined)
      setForegroundLinkOnline(computer.hostDeviceId, false)
      void syncBackgroundConnectionSubtitle(false, computer.name)
    },
    onBeforeClose: (hostId, rawCall, reason, info) => {
      setHostAbortCall(hostId, undefined)
      if (reason === 'reconnect') return
      if (reason === 'cloud-auth') {
        if (info?.authSource === 'dsh') {
          return hydrateLastDshAccount().then(() => loadDshSession(dshServer)).then(session => {
            if (session === null) {
              // Passive DSH expiry (or sign-out): record expiry while keeping any previously
              // persisted DSH account key intact. Only abort remote staged uploads on DSH hosts,
              // leaving local drafts and outbox rows intact for passive expiry; explicit DSH
              // sign-out in Account.tsx / Pair.tsx performs the full cross-host + outbox wipe.
              dshAuthExpiredOrUnknown = true
              if (lastDshAccountKey === undefined) persistLastDshAccount(UNKNOWN_CLOUD_ACCOUNT)
              if (!isDshHost) {
                if (rawCall !== undefined) return flushPendingHostAborts(hostId, rawCall)
                return
              }
              if (rawCall !== undefined) {
                return abortHostStagedAttachments(hostId, rawCall)
                  .then(() => flushPendingHostAborts(hostId, rawCall))
              }
              return abortHostStagedAttachments(hostId)
            }
            const nextAccountKey = dshAccountKey(session)
            const shouldWipeAll = (
              (lastDshAccountKey !== undefined && nextAccountKey !== undefined && nextAccountKey !== lastDshAccountKey)
              || (nextAccountKey === undefined && (lastDshAccountKey !== undefined || dshAuthExpiredOrUnknown))
              || (lastDshAccountKey === undefined && dshAuthExpiredOrUnknown)
            )
            if (nextAccountKey !== undefined) {
              lastDshAccountKey = nextAccountKey
              dshAuthExpiredOrUnknown = false
              persistLastDshAccount(nextAccountKey)
            } else {
              lastDshAccountKey = undefined
              dshAuthExpiredOrUnknown = true
              persistLastDshAccount(UNKNOWN_CLOUD_ACCOUNT)
            }
            if (!shouldWipeAll) return
            clearAllChatDrafts()
            clearAllDraftText()
            if (rawCall !== undefined) {
              const clearAllPromise = clearAllDraftAttachments(rawCall, undefined, { clearOutbox: true, callHostId: hostId })
              const flushPromise = flushAndAwaitHostAborts(hostId, rawCall)
              return Promise.allSettled([clearAllPromise, flushPromise]).then(() => {})
            }
            return clearAllDraftAttachments(undefined, undefined, { clearOutbox: true })
          }).catch(() => {})
        }
        return hydrateLastCloudAccount().then(() => loadCloudSession()).then(session => {
          if (session === null) {
            // Passive cloud-auth expiry: record that expiry occurred while keeping any
            // previously persisted account key intact. Skip aborting unrelated hosts whose
            // connection does not use cloud auth (direct LAN or self-hosted wss:// relays
            // without trusted cloud auth), and on cloud-auth relays only abort remote staged
            // entries without wiping local draft entries, outbox rows, or cached files.
            // Explicit sign-out in Account.tsx / Pair.tsx performs the full cross-host + outbox wipe.
            cloudAuthExpiredOrUnknown = true
            if (lastCloudAccountKey === undefined) persistLastCloudAccount(UNKNOWN_CLOUD_ACCOUNT)
            const usesCloudAuth = info?.usesCloudAuth ?? isOfficialRelayUrl(computer.server)
            if (!usesCloudAuth) {
              if (rawCall !== undefined) return flushPendingHostAborts(hostId, rawCall)
              return
            }
            if (rawCall !== undefined) {
              return abortHostStagedAttachments(hostId, rawCall)
                .then(() => flushPendingHostAborts(hostId, rawCall))
            }
            return abortHostStagedAttachments(hostId)
          }
          const nextAccountKey = cloudAccountKey(session)
          // Conservatively wipe all drafts/outbox whenever:
          // - switching between two known accounts (`issuer|userId` differs),
          // - the incoming session lacks a verifiable user identity, or
          // - prior identity is unknown after passive expiry or an unidentified session.
          const shouldWipeAll = (
            (lastCloudAccountKey !== undefined && nextAccountKey !== undefined && nextAccountKey !== lastCloudAccountKey)
            || (nextAccountKey === undefined && (lastCloudAccountKey !== undefined || cloudAuthExpiredOrUnknown))
            || (lastCloudAccountKey === undefined && cloudAuthExpiredOrUnknown)
          )
          if (nextAccountKey !== undefined) {
            lastCloudAccountKey = nextAccountKey
            cloudAuthExpiredOrUnknown = false
            persistLastCloudAccount(nextAccountKey)
          } else {
            lastCloudAccountKey = undefined
            cloudAuthExpiredOrUnknown = true
            persistLastCloudAccount(UNKNOWN_CLOUD_ACCOUNT)
          }
          if (!shouldWipeAll) return
          clearAllChatDrafts()
          clearAllDraftText()
          if (rawCall !== undefined) {
            const clearAllPromise = clearAllDraftAttachments(rawCall, undefined, { clearOutbox: true, callHostId: hostId })
            const flushPromise = flushAndAwaitHostAborts(hostId, rawCall)
            return Promise.allSettled([clearAllPromise, flushPromise]).then(() => {})
          }
          return clearAllDraftAttachments(undefined, undefined, { clearOutbox: true })
        }).catch(() => {})
      }
      clearHostDrafts(hostId)
      if (rawCall !== undefined) {
        return clearHostDraftAttachments(hostId, rawCall)
          .then(() => flushPendingHostAborts(hostId, rawCall))
      }
      return clearHostDraftAttachments(hostId)
    },
    loadCursor: () => loadNoticeCursor(computer.hostDeviceId),
    onCursor: (boot, seq) => {
      void saveNoticeCursor(computer.hostDeviceId, boot, seq)
    },
  }), [computer.hostDeviceId, computer.name, computer.server, dshServer, isDshHost])
  const link = useTeamLink(computer, identity, hooks)
  // Fallback cleanup for offline host switches/unmounts when useTeamLink had no open
  // client to pass to `onBeforeClose`. Registered AFTER useTeamLink so `useTeamLink`'s
  // cleanup runs first and flushes `stage-upload-abort` on the open client.
  useEffect(() => {
    const hostId = computer.hostDeviceId
    return () => {
      setHostAbortCall(hostId, undefined)
      void clearHostDraftAttachments(hostId)
      clearHostDrafts(hostId)
      setForegroundLinkDialing(hostId, false)
      setForegroundLinkOnline(hostId, false)
    }
  }, [computer.hostDeviceId])
  useEffect(() => {
    if (Platform.OS !== 'android') return
    return onUnifiedPushEvent(event => {
      if (!link.online || !link.hello?.capabilities?.includes('push-register')) return
      if (event.type === 'endpoint' && event.endpoint) {
        void registerHostPushEndpoint(computer.hostDeviceId, link.call, event.endpoint)
      } else if (event.type === 'unregistered') {
        void unregisterHostPushEndpoint(computer.hostDeviceId, link.call)
      }
    })
  }, [link.online, link.hello, link.call, computer.hostDeviceId])
  const value = useMemo<TeamCtx>(() => ({
    team: link.team,
    online: link.online,
    linked: link.linked,
    error: link.error,
    authError: link.authError,
    call: link.call,
    callBinary: link.supportsBinary ? link.callBinary : undefined,
    supportsBinary: link.supportsBinary,
    refresh: link.refresh,
    computer,
    hello: link.hello,
    onFeed: link.onFeed,
  }), [link.team, link.online, link.linked, link.error, link.authError, link.call, link.callBinary, link.supportsBinary, link.refresh, link.hello, link.onFeed, computer])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function DemoProvider({ children }: { children: ReactNode }) {
  const link = useDemoLink()
  const computer = useMemo<SavedComputer>(() => ({ server: 'demo', hostDeviceId: 'demo', hostKey: 'demo', name: 'Demo team' }), [])
  useEffect(() => { void seedDemoComputers() }, [])
  const value = useMemo<TeamCtx>(() => ({ team: link.team, online: true, error: null, call: link.call, computer, hello: DEMO_HELLO }), [link.team, link.call, computer])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

async function seedDemoComputers(): Promise<void> {
  const existing = await listComputers()
  if (existing.computers.length > 0) return
  await SecureStore.setItemAsync('dsbot.computers', JSON.stringify({
    activeId: 'demo',
    computers: [
      { server: 'demo', hostDeviceId: 'demo', hostKey: 'demo-key-alpha', name: 'Demo team', addedAt: Date.now() - 86400000 },
      { server: '10.0.0.5:9877', hostDeviceId: 'demo-2', hostKey: 'demo-key-beta', name: 'Studio Mac', addedAt: Date.now() - 3600000 },
    ],
  }), { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })
}
