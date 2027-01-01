import 'react-native-gesture-handler'
import { StatusBar } from 'expo-status-bar'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, AppState, Linking, Platform, Text, useColorScheme, View } from 'react-native'
import { takePairingFragment } from './src/team/pair-fragment.ts'
import { completeCloudSignIn, parseMobileAuthCallbackUrl, takeWebAuthCallbackParams } from './src/team/cloud-auth.ts'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { DefaultTheme, NavigationContainer, type NavigationState } from '@react-navigation/native'
import { getLang, getLangLoadError, isLangLoaded, isSelectLangInFlight, normalizeMobileLangPref, onLangChange, refreshSystemLang, resolvedLang, resolveTargetLocale, selectLang, setForegroundLanguageActive, setLang, type LangPref } from './src/ui/i18n.ts'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { listComputers, loadComputer, loadIdentityWithMeta, onPrefsChange, readPrefs, setActiveComputer, type PhoneIdentity, type SavedComputer } from './src/store.ts'
import { ComputersCtx, type ComputerActions } from './src/nav/computers.ts'
import { startAppUpdateMonitor } from './src/team/app-update-store.ts'
import { currentAppVersion } from './src/team/app-version.ts'
import { checkMobileReleaseNotes, openMobileReleaseNotes, seedFreshInstallReleaseNotes } from './src/team/release-notes.ts'
import { startMobileAnnouncementMonitor } from './src/team/announcements.ts'
import { AnnouncementModal } from './src/ui/AnnouncementModal.tsx'
import { ConfirmHost } from './src/nav/ConfirmHost.tsx'
import { ReleaseNotesModal } from './src/ui/ReleaseNotesModal.tsx'
import { stopBackgroundSync, stopHeadlessKeepalive } from './src/team/background-task.ts'
import { errorText } from './src/team/link.ts'
import { refreshNativeLocaleChannels } from './src/team/live-activity-bridge.ts'
import { applyBackgroundDeliveryPrefs, refreshBackgroundSubtitle } from './src/team/notification-bridge.ts'
import { parseOpenChatUrl, type OpenChatLink } from './src/team/notifications.ts'
import { clearIosBadge, setNativeUiState } from './src/team/notifications-native'
import { loadSeen } from './src/team/seen.ts'
import { DEMO, DemoProvider, TeamProvider, useTeam } from './src/team/context.tsx'
import { ErrorBoundary } from './src/ui/error-boundary.tsx'
import { avatarClock, noteInput } from './src/ui/avatar/host.ts'
import { palette, ThemeContext, useTheme } from './src/ui/tokens.ts'
import { isLanguagePersistInFlight, onLanguagePersistSettled, readPersistError } from './src/screens/language-persist.ts'
import { Pair } from './src/screens/Pair.tsx'
import ShellB from './src/nav/ShellB.tsx'
import { BrowserSession } from './src/team/BrowserSession'

// Colors follow the computer's prefs plus the phone's light/dark mode. The
// local appearance pref overrides the system scheme.
function useDark(): boolean {
  const system = useColorScheme() === 'dark'
  const [override, setOverride] = useState<string | null>(null)
  useEffect(() => {
    const read = () => void readPrefs().then(prefs => setOverride(prefs.theme ?? 'system')).catch(() => setOverride('system'))
    read()
    return onPrefsChange(read)
  }, [])
  return override === 'dark' || (override !== 'light' && system)
}

// The phone's language pref; undefined until read (and its pack loaded), so the first frame is not in the wrong language.
function useLang(): string | undefined {
  const [langKey, setLangKey] = useState<string | undefined>(undefined)
  useEffect(() => {
    let alive = true
    let hydrated = false
    let lastPrefsLang: LangPref | null = null
    let lastDisplayedKey: string | null = null
    let lastNativeKey: string | null = null
    let notifiedDuringSet = false
    let pendingPrefsSync = false
    setForegroundLanguageActive(true)
    const syncNativeChannels = () => {
      if (
        !alive ||
        isSelectLangInFlight() ||
        isLanguagePersistInFlight() ||
        getLangLoadError() !== null ||
        readPersistError() !== null
      ) {
        return
      }
      const nextKey = `${getLang()}:${resolvedLang()}`
      if (lastNativeKey === nextKey) return
      lastNativeKey = nextKey
      void refreshNativeLocaleChannels()
    }
    const syncDisplay = (syncNative = true) => {
      if (!alive) return
      const nextKey = `${getLang()}:${resolvedLang()}`
      lastDisplayedKey = nextKey
      setLangKey(nextKey)
      if (syncNative) syncNativeChannels()
    }
    const read = () => void readPrefs().then(apply).catch(() => apply({}))
    const flushPendingPrefsSync = () => {
      if (!alive || isSelectLangInFlight() || isLanguagePersistInFlight()) return
      if (pendingPrefsSync) {
        pendingPrefsSync = false
        read()
        return
      }
      if (hydrated) syncNativeChannels()
    }
    const onLang = () => {
      notifiedDuringSet = true
      syncDisplay()
      flushPendingPrefsSync()
    }
    const apply = (prefs: Record<string, string>) => {
      if (!alive) return
      const next = normalizeMobileLangPref(prefs.lang) as LangPref
      // Never cancel a user-initiated async selectLang() in LanguageSettings,
      // never let a superseded writePrefs({ lang }) echo revert a newer manual
      // selection or hide its persist error, and do not overwrite Android
      // KEY_LOCALE before the in-flight selection settles.
      if (isSelectLangInFlight() || isLanguagePersistInFlight()) {
        if (!hydrated || next !== lastPrefsLang) {
          pendingPrefsSync = true
        }
        // Keep langKey undefined while an in-flight selectLang() (e.g. from an
        // Android headless wakeup) is still loading its locale pack, so cold
        // boot does not briefly flash English before onLangChange fires.
        if (!hydrated && !isSelectLangInFlight()) {
          hydrated = true
          syncDisplay(false)
        }
        return
      }
      const persistErr = readPersistError()
      if (hydrated && persistErr !== null && next !== getLang()) {
        return
      }
      // Once hydrated, only react when prefs.lang itself changes in storage;
      // unrelated pref writes (e.g. theme/enterToSend) must not revert an
      // unpersisted manual language selection or clear its persist error banner.
      if (hydrated && next === lastPrefsLang) {
        // Reconcile native channels if a deferred flushPendingPrefsSync() -> read()
        // cycle skipped syncNativeChannels() after an A -> B -> A switch where
        // lastPrefsLang never observed the intermediate write.
        if (next === getLang()) syncNativeChannels()
        return
      }
      const target = resolveTargetLocale(next)
      const wasHydrated = hydrated
      lastPrefsLang = next
      hydrated = true
      if (isLangLoaded(target)) {
        notifiedDuringSet = false
        setLang(next)
        if (!notifiedDuringSet) syncDisplay()
        return
      }
      // If a concurrent background/headless wakeup just failed to load this
      // exact persisted locale on cold boot, keep the fallback display and
      // defer retry to AppState active or explicit user action instead of
      // immediately firing a duplicate selectLang().
      if (!wasHydrated && getLangLoadError()?.pref === next) {
        if (lastDisplayedKey === null) syncDisplay(false)
        return
      }
      // selectLang() notifies onLangChange on both commit and failure; rely on
      // the subscription below so syncDisplay() is never invoked twice.
      void selectLang(next).catch(() => {})
    }
    const offLang = onLangChange(onLang)
    const offPersistSettled = onLanguagePersistSettled(flushPendingPrefsSync)
    read()
    const offPrefs = onPrefsChange(read)
    const syncSystemLocale = () => {
      if (!hydrated || getLang() !== 'system') return
      const nextKey = `system:${resolveTargetLocale('system')}`
      const pending = refreshSystemLang()
      if (pending !== null) {
        void pending.catch(() => {})
      } else if (lastDisplayedKey !== nextKey) {
        syncDisplay()
      }
    }
    const appSub = AppState.addEventListener('change', state => {
      if (state !== 'active' || isSelectLangInFlight()) return
      const err = getLangLoadError()
      if (err !== null) {
        // Retry only when the failed target matches the persisted preference;
        // otherwise keep unpersisted manual selection errors for LanguageSettings
        // unless the OS locale itself changed while following system.
        void readPrefs().then(prefs => {
          if (!alive || isSelectLangInFlight()) return
          const persisted = normalizeMobileLangPref(prefs.lang) as LangPref
          if (persisted === err.pref) {
            void selectLang(persisted).catch(() => {})
            return
          }
          syncSystemLocale()
        }).catch(() => {
          if (!alive || isSelectLangInFlight()) return
          syncSystemLocale()
        })
        return
      }
      syncSystemLocale()
    })
    return () => { alive = false; setForegroundLanguageActive(false); offPrefs(); offLang(); offPersistSettled(); appSub.remove() }
  }, [])
  return langKey
}

function ThemeProvider({ children }: { children: React.ReactNode }) {
  const dark = useDark()
  const { team } = useTeam()
  const prefs = team?.prefs
  const theme = prefs?.theme
  const accent = prefs?.accent
  const themesKey = JSON.stringify(prefs?.themes ?? null)
  const value = useMemo(
    () => ({ dark, p: palette(dark, { theme, accent, themes: prefs?.themes }) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dark, theme, accent, themesKey],
  )
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

function isOnRootChat(state: NavigationState | undefined): boolean {
  if (!state || !Array.isArray(state.routes) || state.routes.length === 0) return true
  const active = state.routes[state.index ?? state.routes.length - 1]
  return active?.name === 'Chat'
}

// The navigator lives inside the palette provider so its container theme can
// follow the computer's theme instead of flashing the default white.
function ThemedShell({ lang, openLink, onOpenLinkHandled, announcementsReady = false }: { lang?: string; openLink?: OpenChatLink | null; onOpenLinkHandled?: () => void; announcementsReady?: boolean }) {
  const dark = useDark()
  // A language change re-mounts the navigator so every screen reads the new
  // strings; the saved navigation state keeps the user where they were.
  const navState = useRef<NavigationState | undefined>(undefined)
  const [onRootChat, setOnRootChat] = useState(() => isOnRootChat(navState.current))
  const { team } = useTeam()
  const prefs = team?.prefs
  const theme = prefs?.theme
  const accent = prefs?.accent
  const themesKey = JSON.stringify(prefs?.themes ?? null)
  const value = useMemo(
    () => ({ dark, p: palette(dark, { theme, accent, themes: prefs?.themes }) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dark, theme, accent, themesKey],
  )
  // The marks move at the computer's motion levels (Settings → Appearance there), set
  // before the marks below are made (their effects run after this one).
  useLayoutEffect(() => { avatarClock.setPrefs(team?.prefs) }, [team?.prefs])
  const navTheme = useMemo(() => ({
    dark,
    colors: {
      primary: value.p.accent,
      background: value.p.main,
      card: value.p.sidebar,
      text: value.p.ink,
      border: value.p.line,
      notification: value.p.accent,
    },
    fonts: DefaultTheme.fonts,
  }), [dark, value])
  return (
    <ThemeContext.Provider value={value}>
      <NavigationContainer
        key={lang}
        theme={navTheme}
        initialState={navState.current}
        onStateChange={(state) => {
          navState.current = state
          setOnRootChat(isOnRootChat(state))
        }}
      >
        <ErrorBoundary>
          <ShellB openLink={openLink} onOpenLinkHandled={onOpenLinkHandled} />
          <ReleaseNotesModal host="auto" />
          <AnnouncementModal host="auto" ready={announcementsReady && onRootChat} />
          <ConfirmHost />
        </ErrorBoundary>
      </NavigationContainer>
    </ThemeContext.Provider>
  )
}

function Linked({ computer, identity, lang, openLink, onOpenLinkHandled, announcementsReady = false }: { computer: SavedComputer; identity: PhoneIdentity; lang?: string; openLink?: OpenChatLink | null; onOpenLinkHandled?: () => void; announcementsReady?: boolean }) {
  return (
    <TeamProvider computer={computer} identity={identity}>
      <ThemedShell lang={lang} openLink={openLink} onOpenLinkHandled={onOpenLinkHandled} announcementsReady={announcementsReady} />
    </TeamProvider>
  )
}

function Boot({ lang }: { lang?: string }) {
  const { p } = useTheme()
  const [identity, setIdentity] = useState<PhoneIdentity | null>(null)
  const [hadExistingIdentity, setHadExistingIdentity] = useState<boolean | null>(null)
  const [computer, setComputer] = useState<SavedComputer | null | undefined>(undefined)
  const [bootError, setBootError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [offer, setOffer] = useState<string | null>(null)
  const [openLink, setOpenLink] = useState<OpenChatLink | null>(null)
  const [seenReady, setSeenReady] = useState(false)
  const [releaseNotesSettled, setReleaseNotesSettled] = useState(false)
  const releaseNotesCheckedRef = useRef(false)
  const uiReadyRef = useRef<Promise<unknown>>(Promise.resolve())
  const bgPrefsScopeRef = useRef<string | null>(null)

  useEffect(() => {
    let active = true
    void loadSeen().finally(() => setSeenReady(true))
    let appSub: { remove(): void } | undefined
    if (Platform.OS === 'android') {
      stopHeadlessKeepalive()
      stopBackgroundSync()
      const syncUiState = (state: string | null | undefined) => {
        const foreground = state !== 'background' && state !== 'inactive'
        if (foreground) {
          stopHeadlessKeepalive()
          stopBackgroundSync()
        }
        return setNativeUiState(true, foreground).catch(() => {})
      }
      uiReadyRef.current = syncUiState(AppState.currentState)
      appSub = AppState.addEventListener('change', next => { void syncUiState(next) })
    } else if (Platform.OS === 'ios') {
      if (AppState.currentState === 'active') void clearIosBadge()
      appSub = AppState.addEventListener('change', next => {
        if (next === 'active') void clearIosBadge()
      })
    }
    const stopUpdater = startAppUpdateMonitor()
    const applyDeepLink = async (url?: string | null) => {
      if (!url) return false
      if (url.startsWith('dsbot://pair')) {
        if (active) { setOffer(url); setAdding(true) }
        return true
      }
      const authCb = parseMobileAuthCallbackUrl(url)
      if (authCb !== null) {
        const finished = await completeCloudSignIn(authCb, { isWeb: false }).catch(() => null)
        if (active && finished?.ok && finished.pendingOffer) {
          setOffer(finished.pendingOffer)
          setAdding(true)
        }
        return true
      }
      const target = parseOpenChatUrl(url)
      if (target === null) return false
      if (!DEMO && target.hostId) {
        const { computers } = await listComputers()
        const matched = computers.find(item => item.hostDeviceId === target.hostId)
        if (matched === undefined) {
          if (target.kind !== 'needs') return false
          if (active) {
            setAdding(false)
            setOpenLink({ kind: 'needs' })
          }
          return true
        }
        await setActiveComputer(matched.hostDeviceId)
        if (active) {
          setAdding(false)
          setComputer(matched)
          setOpenLink(target)
        }
        return true
      }
      if (active) {
        setAdding(false)
        setOpenLink(target)
      }
      return true
    }

    if (Platform.OS === 'web') {
      const webAuthCb = takeWebAuthCallbackParams(window.location, window.history)
      if (webAuthCb !== null) {
        void completeCloudSignIn(webAuthCb, { isWeb: true }).then((finished) => {
          if (active && finished.ok && finished.pendingOffer) {
            setOffer(finished.pendingOffer)
            setAdding(true)
          }
        }).catch(() => {})
      }
      const uri = takePairingFragment(window.location, window.history)
      if (uri !== undefined) { setOffer(uri); setAdding(true) }
    }

    if (!DEMO) {
      Promise.all([
        loadIdentityWithMeta(),
        Platform.OS === 'web' ? Promise.resolve(null) : Linking.getInitialURL().catch(() => null),
      ])
        .then(async ([identityMeta, initialUrl]) => {
          if (!active) return
          setIdentity(identityMeta.identity)
          setHadExistingIdentity(identityMeta.existed)
          // Fresh installs silently record the current version right away so quitting on
          // the pairing screen does not turn the next launch into a false upgrade. Existing
          // installs wait until ThemedShell (hosting ReleaseNotesModal) is mounted before
          // claiming lastSeenVersion so an unpaired launch never swallows the popup.
          if (!identityMeta.existed) {
            void seedFreshInstallReleaseNotes({ currentVersion: currentAppVersion() })
          }
          const handledHost = initialUrl ? await applyDeepLink(initialUrl) : false
          if (!active) return
          if (!handledHost || !parseOpenChatUrl(initialUrl)?.hostId) {
            const saved = await loadComputer()
            if (active) setComputer(saved ?? null)
          }
        })
        .catch(failure => { if (active) setBootError(errorText(failure)) })
    } else if (Platform.OS !== 'web') {
      void Linking.getInitialURL().then(url => applyDeepLink(url)).catch(() => {})
    }

    const urlSub = Platform.OS === 'web'
      ? undefined
      : Linking.addEventListener('url', event => { void applyDeepLink(event.url) })

    return () => {
      active = false
      stopUpdater()
      appSub?.remove()
      urlSub?.remove()
      if (Platform.OS === 'android') void setNativeUiState(false, false)
    }
  }, [])

  const appMountedRef = useRef(true)
  useEffect(() => () => { appMountedRef.current = false }, [])

  const shellMounted = !DEMO && identity !== null && hadExistingIdentity !== null && computer !== null && computer !== undefined && !adding && lang !== undefined && seenReady
  useEffect(() => {
    if (!shellMounted || releaseNotesCheckedRef.current) return
    releaseNotesCheckedRef.current = true
    void checkMobileReleaseNotes({
      currentVersion: currentAppVersion(),
      hadExistingIdentity,
    }).then((result) => {
      if (appMountedRef.current && result.show) {
        openMobileReleaseNotes({ mode: 'auto', current: result.current })
      }
    }).catch(() => {}).finally(() => {
      if (appMountedRef.current) setReleaseNotesSettled(true)
    })
  }, [shellMounted, hadExistingIdentity])

  // Start remote announcements only after onboarding finishes and the post-upgrade
  // release-notes check settles so native Modals never collide on launch.
  useEffect(() => {
    if (!shellMounted || !releaseNotesSettled) return undefined
    return startMobileAnnouncementMonitor()
  }, [shellMounted, releaseNotesSettled])

  useEffect(() => {
    if (Platform.OS !== 'android') return
    if (lang === undefined || (!DEMO && computer === undefined)) return
    const scopeKey = DEMO ? 'demo' : (computer ? `${computer.hostDeviceId}:${computer.name}` : 'none')
    if (bgPrefsScopeRef.current === scopeKey) {
      void uiReadyRef.current.then(() => refreshBackgroundSubtitle(computer?.name, computer?.hostDeviceId))
      return
    }
    bgPrefsScopeRef.current = scopeKey
    void uiReadyRef.current.then(() => applyBackgroundDeliveryPrefs(computer?.name, computer?.hostDeviceId))
  }, [computer, lang])

  const actions = useMemo<ComputerActions>(() => ({
    add: () => setAdding(true),
    switchTo: id => void setActiveComputer(id).then(loadComputer).then(next => setComputer(next ?? null)),
    reload: () => void loadComputer().then(next => setComputer(next ?? null)),
  }), [])
  const paired = useCallback((next: SavedComputer) => { setAdding(false); setOffer(null); setComputer(next) }, [])
  const clearOpenLink = useCallback(() => setOpenLink(null), [])

  if (DEMO && lang !== undefined && seenReady) {
    return <ComputersCtx.Provider value={actions}><DemoProvider><ThemedShell lang={lang} openLink={openLink} onOpenLinkHandled={clearOpenLink} /></DemoProvider></ComputersCtx.Provider>
  }
  if (bootError !== null) return <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: p.main }}><Text style={{ color: p.danger }}>{bootError}</Text></View>
  if (identity === null || computer === undefined || lang === undefined || !seenReady) return <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: p.main }}><ActivityIndicator color={p.accent} /></View>
  if (computer === null || adding) return <ThemeProvider><Pair identity={identity} offer={offer} onPaired={paired} onCancel={computer !== null ? () => { setAdding(false); setOffer(null) } : undefined} /></ThemeProvider>
  return <ComputersCtx.Provider value={actions}><Linked computer={computer} identity={identity} lang={lang} openLink={openLink} onOpenLinkHandled={clearOpenLink} announcementsReady={releaseNotesSettled} /></ComputersCtx.Provider>
}

export default function App() {
  const dark = useDark()
  const lang = useLang()
  const rootTheme = useMemo(() => ({ dark, p: palette(dark) }), [dark])
  return (
    // A touch anywhere keeps the marks awake (avatar/clock.ts rests them after a while).
    <GestureHandlerRootView style={{ flex: 1 }} onTouchStart={noteInput}>
      <SafeAreaProvider>
        <ThemeContext.Provider value={rootTheme}>
          <ErrorBoundary>
            <BrowserSession><Boot lang={lang} /></BrowserSession>
          </ErrorBoundary>
        </ThemeContext.Provider>
        <StatusBar style={dark ? 'light' : 'dark'} />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  )
}
