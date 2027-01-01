import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { Platform } from 'react-native'
import type { PhoneIdentity, SavedComputer } from '../store.ts'
import { listComputers, onPrefsChange, readPrefs } from '../store.ts'
import * as SecureStore from '../storage'
import type { TeamState } from '../connection.ts'
import { offline, useTeamLink, type TeamLinkHooks } from './link.ts'
import { loadCloudSession, onCloudAuthChange } from './cloud-auth.ts'
import { isOfficialRelayUrl } from './cloud-auth-core.ts'
import { DEFAULT_DSH_SERVER, isDshComputer, loadDshSession, normalizeDshServerUrl, onDshAuthChange } from './dsh-auth.ts'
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
const UNKNOWN_ACCOUNT = '__unknown__'
const LOCAL_STORE = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }

interface AccountTracker {
  hydrate: () => Promise<void>
  markExpired: () => void
  reconcileActiveSession: (nextAccountKey: string | undefined) => boolean
  resetForTests: () => void
}

// Tracks the last signed-in account identity for an auth source (`cloud` or `dsh`).
// Passive token expiry records expiry without wiping unrelated hosts' drafts, while
// signing into a different account — or discovering a mismatch on startup after an
// interrupted/failed persistence write — wipes all local drafts and outbox rows cleanly.
function createAccountTracker(storageKey: string): AccountTracker {
  let key: string | undefined
  let expiredOrUnknown = false
  let hydrated = false
  let hydratePromise: Promise<void> | undefined
  let persistedValue: string | undefined
  let persistSeq = 0

  const persist = (value: string): void => {
    if (persistedValue === value) return
    const seq = ++persistSeq
    void SecureStore.setItemAsync(storageKey, value, LOCAL_STORE)
      .then(() => {
        if (seq === persistSeq) persistedValue = value
      })
      .catch(() => {
        if (seq === persistSeq && persistedValue === value) persistedValue = undefined
      })
  }

  const hydrate = async (): Promise<void> => {
    if (hydrated) return
    if (hydratePromise === undefined) {
      hydratePromise = SecureStore.getItemAsync(storageKey, LOCAL_STORE)
        .then(stored => {
          hydrated = true
          if (stored === UNKNOWN_ACCOUNT) {
            if (persistSeq === 0) persistedValue = UNKNOWN_ACCOUNT
            if (persistSeq === 0 && key === undefined) expiredOrUnknown = true
          } else if (typeof stored === 'string' && stored !== '') {
            if (persistSeq === 0) persistedValue = stored
            if (key === undefined) key = stored
          }
        })
        .catch(() => {
          // Leave `hydrated = false` so a transient SecureStore read failure on
          // startup can be retried on a subsequent hydrate() call.
        })
        .finally(() => {
          hydratePromise = undefined
        })
    }
    await hydratePromise
  }

  const markExpired = (): void => {
    expiredOrUnknown = true
    if (key === undefined) persist(UNKNOWN_ACCOUNT)
  }

  const reconcileActiveSession = (nextAccountKey: string | undefined): boolean => {
    // Conservatively wipe all drafts/outbox whenever:
    // - switching between two known accounts (stored key differs from active session),
    // - the incoming session lacks a verifiable user identity after a prior session/expiry, or
    // - we saw a passive expiry/unknown state with no known previous account key.
    const shouldWipeAll = (
      (key !== undefined && nextAccountKey !== undefined && nextAccountKey !== key)
      || (nextAccountKey === undefined && (key !== undefined || expiredOrUnknown))
      || (key === undefined && expiredOrUnknown)
    )
    if (nextAccountKey !== undefined) {
      key = nextAccountKey
      expiredOrUnknown = false
      persist(nextAccountKey)
    } else {
      key = undefined
      expiredOrUnknown = true
      persist(UNKNOWN_ACCOUNT)
    }
    return shouldWipeAll
  }

  const resetForTests = (): void => {
    key = undefined
    expiredOrUnknown = false
    hydrated = false
    hydratePromise = undefined
    persistedValue = undefined
    persistSeq = 0
  }

  return { hydrate, markExpired, reconcileActiveSession, resetForTests }
}

const cloudAccountTracker = createAccountTracker(LAST_CLOUD_ACCOUNT_KEY)

function normalizeDshServerKey(server: string): string {
  try {
    return normalizeDshServerUrl(server)
  } catch {
    return server.trim().replace(/\/+$/, '')
  }
}

interface PerServerAccountTrackerStore {
  forServer: (server: string) => AccountTracker
  resetForTests: () => void
}

function createPerServerAccountTracker(storageKey: string): PerServerAccountTrackerStore {
  interface ServerEntry {
    key: string | undefined
    expiredOrUnknown: boolean
    dirty: boolean
  }
  const servers = new Map<string, ServerEntry>()
  let hydrated = false
  let hydratePromise: Promise<void> | undefined
  let persistedJson: string | undefined
  let persistSeq = 0
  let pendingPersist = false

  const getEntry = (server: string): ServerEntry => {
    let entry = servers.get(server)
    if (entry === undefined) {
      entry = { key: undefined, expiredOrUnknown: false, dirty: false }
      servers.set(server, entry)
    }
    return entry
  }

  const serialize = (): string => {
    const record: Record<string, string> = {}
    for (const [server, entry] of servers.entries()) {
      if (entry.key !== undefined) {
        record[server] = entry.key
      } else if (entry.expiredOrUnknown) {
        record[server] = UNKNOWN_ACCOUNT
      }
    }
    return JSON.stringify(record)
  }

  const persist = (): void => {
    if (!hydrated) {
      pendingPersist = true
      return
    }
    pendingPersist = false
    const serialized = serialize()
    if (persistedJson === serialized) return
    const seq = ++persistSeq
    void SecureStore.setItemAsync(storageKey, serialized, LOCAL_STORE)
      .then(() => {
        if (seq === persistSeq) persistedJson = serialized
      })
      .catch(() => {
        if (seq === persistSeq && persistedJson === serialized) persistedJson = undefined
      })
  }

  const applyStoredEntry = (server: string, value: unknown): void => {
    if (typeof value !== 'string' || value === '') return
    const normalized = normalizeDshServerKey(server)
    if (normalized === '') return
    const entry = getEntry(normalized)
    if (entry.dirty) return
    if (value === UNKNOWN_ACCOUNT) {
      if (entry.key === undefined) entry.expiredOrUnknown = true
    } else if (entry.key === undefined) {
      entry.key = value
    }
  }

  const hydrate = async (): Promise<void> => {
    if (hydrated) return
    if (hydratePromise === undefined) {
      hydratePromise = SecureStore.getItemAsync(storageKey, LOCAL_STORE)
        .then(stored => {
          hydrated = true
          if (typeof stored === 'string' && stored !== '') {
            let parsedJson = false
            if (stored.startsWith('{')) {
              try {
                const parsed = JSON.parse(stored)
                if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  for (const [server, value] of Object.entries(parsed as Record<string, unknown>)) {
                    applyStoredEntry(server, value)
                  }
                  if (persistSeq === 0) persistedJson = stored
                  parsedJson = true
                }
              } catch {
                // Fall through to legacy scalar handling.
              }
            }
            if (!parsedJson) {
              // Backward-compatible hydration of a legacy scalar string (`server|account` or UNKNOWN_ACCOUNT).
              if (stored === UNKNOWN_ACCOUNT) {
                applyStoredEntry(DEFAULT_DSH_SERVER, UNKNOWN_ACCOUNT)
              } else {
                const sep = stored.indexOf('|')
                const legacyServer = sep > 0 ? stored.slice(0, sep) : DEFAULT_DSH_SERVER
                applyStoredEntry(legacyServer, stored)
              }
            }
          }
          if (pendingPersist) persist()
        })
        .catch(() => {
          // Leave `hydrated = false` so a transient SecureStore read failure on
          // startup can be retried on a subsequent hydrate() call.
        })
        .finally(() => {
          hydratePromise = undefined
        })
    }
    await hydratePromise
  }

  const forServer = (server: string): AccountTracker => {
    const normalized = normalizeDshServerKey(server)
    return {
      hydrate,
      markExpired: () => {
        const entry = getEntry(normalized)
        entry.dirty = true
        entry.expiredOrUnknown = true
        if (entry.key === undefined) persist()
      },
      reconcileActiveSession: (nextAccountKey: string | undefined): boolean => {
        const entry = getEntry(normalized)
        const shouldWipeAll = (
          (entry.key !== undefined && nextAccountKey !== undefined && nextAccountKey !== entry.key)
          || (nextAccountKey === undefined && (entry.key !== undefined || entry.expiredOrUnknown))
          || (entry.key === undefined && entry.expiredOrUnknown)
        )
        entry.dirty = true
        if (nextAccountKey !== undefined) {
          entry.key = nextAccountKey
          entry.expiredOrUnknown = false
        } else {
          entry.key = undefined
          entry.expiredOrUnknown = true
        }
        persist()
        return shouldWipeAll
      },
      resetForTests: () => {
        servers.delete(normalized)
      },
    }
  }

  const resetForTests = (): void => {
    servers.clear()
    hydrated = false
    hydratePromise = undefined
    persistedJson = undefined
    persistSeq = 0
    pendingPersist = false
  }

  return { forServer, resetForTests }
}

const dshAccountTrackers = createPerServerAccountTracker(LAST_DSH_ACCOUNT_KEY)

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
    ? normalizeDshServerKey(session.serverUrl)
    : ''
  return `${server}|${account}`
}

function wipeAllDraftsAndOutbox(
  hostId?: string,
  rawCall?: (endpoint: string, payload?: unknown) => Promise<unknown>,
): Promise<void> {
  clearAllChatDrafts()
  clearAllDraftText()
  if (hostId !== undefined && rawCall !== undefined) {
    const clearAllPromise = clearAllDraftAttachments(rawCall, undefined, { clearOutbox: true, callHostId: hostId })
    const flushPromise = flushAndAwaitHostAborts(hostId, rawCall)
    return Promise.allSettled([clearAllPromise, flushPromise]).then(() => {})
  }
  return clearAllDraftAttachments(undefined, undefined, { clearOutbox: true })
}

export function resetCloudAccountTrackingForTests(): void {
  cloudAccountTracker.resetForTests()
  dshAccountTrackers.resetForTests()
}

export function TeamProvider({ computer, identity, children }: { computer: SavedComputer; identity: PhoneIdentity; children: ReactNode }) {
  const keepAliveBg = useRef(false)
  const isDshHost = isDshComputer(computer)
  const dshServer = isDshHost ? normalizeDshServerKey(computer.server) : DEFAULT_DSH_SERVER
  useEffect(() => {
    void cloudAccountTracker.hydrate().then(() => loadCloudSession()).then(session => {
      if (session === null) return
      const key = cloudAccountKey(session)
      if (key === undefined) {
        // A legacy or user-less session has no verifiable user.id: mark unknown/expired
        // without wiping on mount so repeated startups do not clear drafts, while any
        // subsequent auth-change sign-in still reconciles conservatively.
        cloudAccountTracker.markExpired()
        return
      }
      if (cloudAccountTracker.reconcileActiveSession(key)) {
        void wipeAllDraftsAndOutbox()
      }
    }).catch(() => {})
  }, [])
  useEffect(() => {
    if (!isDshHost) return
    const tracker = dshAccountTrackers.forServer(dshServer)
    void tracker.hydrate().then(() => loadDshSession(dshServer)).then(session => {
      if (session === null) return
      const key = dshAccountKey(session)
      if (key === undefined) {
        tracker.markExpired()
        return
      }
      if (tracker.reconcileActiveSession(key)) {
        void wipeAllDraftsAndOutbox()
      }
    }).catch(() => {})
  }, [isDshHost, dshServer])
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
        const isDsh = info?.authSource === 'dsh'
        const tracker = isDsh ? dshAccountTrackers.forServer(dshServer) : cloudAccountTracker
        const loadSession = isDsh
          ? () => loadDshSession(dshServer).then(s => (s === null ? null : { key: dshAccountKey(s) }))
          : () => loadCloudSession().then(s => (s === null ? null : { key: cloudAccountKey(s) }))
        const hostUsesAuth = isDsh ? isDshHost : (info?.usesCloudAuth ?? isOfficialRelayUrl(computer.server))
        return tracker.hydrate().then(loadSession).then(session => {
          if (session === null) {
            // Passive auth expiry: record expiry while keeping any previously persisted
            // account key intact. Skip aborting unrelated hosts whose connection does not
            // use this auth source, and on matching hosts only abort remote staged uploads
            // without wiping local drafts, outbox rows, or cached files.
            // Explicit sign-out in Account.tsx / Pair.tsx performs the full cross-host + outbox wipe.
            tracker.markExpired()
            if (!hostUsesAuth) {
              if (rawCall !== undefined) return flushPendingHostAborts(hostId, rawCall)
              return
            }
            if (rawCall !== undefined) {
              return abortHostStagedAttachments(hostId, rawCall)
                .then(() => flushPendingHostAborts(hostId, rawCall))
            }
            return abortHostStagedAttachments(hostId)
          }
          if (!tracker.reconcileActiveSession(session.key)) return
          return wipeAllDraftsAndOutbox(hostId, rawCall)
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
