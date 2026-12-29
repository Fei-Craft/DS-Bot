import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { Platform } from 'react-native'
import type { PhoneIdentity, SavedComputer } from '../store.ts'
import { listComputers, onPrefsChange, readPrefs } from '../store.ts'
import * as SecureStore from '../storage'
import type { TeamState } from '../connection.ts'
import { offline, useTeamLink, type TeamLinkHooks } from './link.ts'
import { loadCloudSession, onCloudAuthChange } from './cloud-auth.ts'
import { clearAllDraftAttachments, clearHostDraftAttachments, flushPendingHostAborts, setHostAbortCall } from '../screens/chat/draft-attachments.ts'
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

// Track the last signed-in cloud account ID so passive token expiry does not wipe
// unrelated LAN/self-hosted hosts' drafts, while signing into a different cloud
// account wipes all local drafts and outbox rows cleanly.
let lastCloudUserId: string | undefined

export function resetCloudAccountTrackingForTests(): void {
  lastCloudUserId = undefined
}

export function TeamProvider({ computer, identity, children }: { computer: SavedComputer; identity: PhoneIdentity; children: ReactNode }) {
  const keepAliveBg = useRef(false)
  useEffect(() => {
    void loadCloudSession().then(session => {
      const uid = typeof session?.user?.id === 'string' && session.user.id !== '' ? session.user.id : undefined
      if (uid !== undefined && lastCloudUserId === undefined) lastCloudUserId = uid
    }).catch(() => {})
  }, [])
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
    subscribeCloudAuth: onCloudAuthChange,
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
    onBeforeClose: (hostId, rawCall, reason) => {
      setHostAbortCall(hostId, undefined)
      if (reason === 'reconnect') return
      if (reason === 'cloud-auth') {
        return loadCloudSession().then(session => {
          if (session === null) {
            // Passive cloud-auth expiry: abort remote staged entries on the closing host
            // without wiping unrelated hosts' local drafts or outbox rows. Explicit sign-out
            // in Account.tsx / Pair.tsx performs the full cross-host + outbox wipe.
            if (rawCall !== undefined) {
              return clearHostDraftAttachments(hostId, rawCall)
                .then(() => flushPendingHostAborts(hostId, rawCall))
            }
            return clearHostDraftAttachments(hostId)
          }
          const nextUserId = typeof session.user?.id === 'string' && session.user.id !== ''
            ? session.user.id
            : undefined
          const accountChanged = lastCloudUserId !== undefined && nextUserId !== undefined && nextUserId !== lastCloudUserId
          if (nextUserId !== undefined) lastCloudUserId = nextUserId
          if (!accountChanged) return
          clearAllChatDrafts()
          clearAllDraftText()
          if (rawCall !== undefined) {
            return clearHostDraftAttachments(hostId, rawCall)
              .then(() => flushPendingHostAborts(hostId, rawCall))
              .then(() => clearAllDraftAttachments(undefined, undefined, { clearOutbox: true }))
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
  }), [computer.hostDeviceId, computer.name])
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
