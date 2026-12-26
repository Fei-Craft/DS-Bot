import { useSyncExternalStore } from 'react'
import { AppState, Platform } from 'react-native'
import * as SecureStore from '../storage'
import { readPrefs, writePrefs } from '../store.ts'
import { currentAppVersion } from './app-version.ts'
import {
  ANNOUNCEMENTS_PREF_KEY,
  MOBILE_ANNOUNCEMENTS_POLL_MS,
  createMobileAnnouncementStore,
  type MobileAnnouncementSnapshot,
} from './announcements-core.ts'

export type { MobileAnnouncementSnapshot }

const LOCAL = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }

const store = createMobileAnnouncementStore({
  storage: {
    getItemAsync: key => SecureStore.getItemAsync(key, LOCAL),
    setItemAsync: (key, value) => SecureStore.setItemAsync(key, value, LOCAL),
  },
  readEnabled: async () => {
    const prefs = await readPrefs()
    return prefs[ANNOUNCEMENTS_PREF_KEY] !== 'off'
  },
  writeEnabled: async (enabled) => {
    await writePrefs({ [ANNOUNCEMENTS_PREF_KEY]: enabled ? 'on' : 'off' })
  },
  getVersion: () => currentAppVersion(),
  getPlatform: () => (Platform.OS === 'ios' || Platform.OS === 'android' ? ['mobile', Platform.OS] : ['mobile', 'web']),
})

export function useMobileAnnouncements(): MobileAnnouncementSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

export function openMobileAnnouncements(): void {
  void store.load().then(() => { store.openManual() })
}

export function closeMobileAnnouncements(mode?: 'auto' | 'manual'): void {
  store.closeModal(mode)
}

export function dismissMobileAnnouncement(ids: string | string[]): Promise<MobileAnnouncementSnapshot> {
  return store.dismiss(ids)
}

export function refreshMobileAnnouncements(force = true): Promise<MobileAnnouncementSnapshot> {
  return store.refresh({ force, autoOpen: false })
}

export function setMobileAnnouncementsEnabled(enabled: boolean): Promise<MobileAnnouncementSnapshot> {
  return store.setEnabled(enabled)
}

/**
 * Starts periodic and foreground-resume official announcement checks on mobile.
 * Returns a cleanup callback suitable for `useEffect`.
 */
export function startMobileAnnouncementMonitor(): () => void {
  let stopped = false
  void store.load().then(() => {
    if (!stopped) void store.refresh({ force: false, autoOpen: true })
  })
  const timer = setInterval(() => {
    if (!stopped) void store.refresh({ force: false, autoOpen: true })
  }, MOBILE_ANNOUNCEMENTS_POLL_MS)
  const sub = AppState.addEventListener('change', (nextState) => {
    if (!stopped && nextState === 'active') {
      void store.refresh({ force: false, autoOpen: true })
    }
  })
  return () => {
    stopped = true
    clearInterval(timer)
    sub.remove()
  }
}
