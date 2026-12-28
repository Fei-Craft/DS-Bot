import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { AccessibilityInfo, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { createFeedbackStore, type FeedbackNotice, type FeedbackStore, type FeedbackTone } from './async-action-core.ts'
import { t } from './i18n.ts'
import { radius, shadow, type as typeScale, useTheme } from './tokens.ts'

const NOTICE_AUTO_DISMISS_MS = 4000

interface FeedbackContextValue {
  store: FeedbackStore
  showError: (message: string, options?: { ownerId?: string; onRetry?: () => void }) => number
  showNotice: (message: string, options?: { tone?: Exclude<FeedbackTone, 'error'>; ownerId?: string }) => number
  dismiss: (id?: number) => void
  dismissByOwner: (ownerId: string) => void
  registerModalHost: () => () => void
}

const FeedbackContext = createContext<FeedbackContextValue | null>(null)
const ModalHostCountContext = createContext<number>(0)

export function ActionFeedbackProvider({ children }: { children: ReactNode }) {
  const storeRef = useRef<FeedbackStore | null>(null)
  if (storeRef.current === null) storeRef.current = createFeedbackStore()
  const store = storeRef.current
  const [modalHostCount, setModalHostCount] = useState(0)
  const notice = useActiveNotice(store)

  useEffect(() => {
    if (notice === null) return undefined
    AccessibilityInfo.announceForAccessibility?.(notice.message)
    if (notice.tone === 'error') return undefined
    const timer = setTimeout(() => store.dismiss(notice.id), NOTICE_AUTO_DISMISS_MS)
    return () => clearTimeout(timer)
  }, [notice?.id, notice?.tone, notice?.message, store])

  const value = useMemo<FeedbackContextValue>(() => ({
    store,
    showError: (message, options) => store.show({ tone: 'error', message, ownerId: options?.ownerId, onRetry: options?.onRetry }),
    showNotice: (message, options) => store.show({ tone: options?.tone ?? 'info', message, ownerId: options?.ownerId }),
    dismiss: (id) => store.dismiss(id),
    dismissByOwner: (ownerId) => store.dismissByOwner(ownerId),
    registerModalHost: () => {
      setModalHostCount(count => count + 1)
      return () => setModalHostCount(count => Math.max(0, count - 1))
    },
  }), [store])

  return (
    <FeedbackContext.Provider value={value}>
      <ModalHostCountContext.Provider value={modalHostCount}>
        {children}
      </ModalHostCountContext.Provider>
    </FeedbackContext.Provider>
  )
}

export function useActionFeedback(): FeedbackContextValue | null {
  return useContext(FeedbackContext)
}

function useActiveNotice(store: FeedbackStore | null): FeedbackNotice | null {
  const subscribe = useMemo(
    () => (store ? store.subscribe : () => () => {}),
    [store],
  )
  const getSnapshot = useMemo(
    () => (store ? store.getSnapshot : () => null),
    [store],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

// Floating dismissible feedback toast layered above active screens and modal sheets.
// Non-blocking notices auto-dismiss; errors stay visible until dismissed or retried.
export function ActionFeedbackToast({ inModal = false, active: hostActive = true, bottomOffset }: { inModal?: boolean; active?: boolean; bottomOffset?: number }) {
  const ctx = useActionFeedback()
  const modalHostCount = useContext(ModalHostCountContext)
  const { p } = useTheme()
  const insets = useSafeAreaInsets()
  const notice = useActiveNotice(ctx?.store ?? null)

  useEffect(() => {
    if (!inModal || !hostActive || ctx === null) return undefined
    return ctx.registerModalHost()
  }, [inModal, hostActive, ctx])

  // Yield root toast to an active modal-hosted toast so native Modal windows show
  // the error above the modal scrim without rendering a duplicate on web.
  const suppressed = (!inModal && modalHostCount > 0) || (inModal && !hostActive)
  const active = suppressed ? null : notice

  if (active === null || ctx === null) return null
  const isError = active.tone === 'error'
  const accentBar = isError ? p.danger : active.tone === 'success' ? p.green : p.accent

  return (
    <View
      pointerEvents="box-none"
      style={[styles.host, { bottom: bottomOffset ?? Math.max(insets.bottom, 16) + 8 }]}
    >
      <View
        accessibilityRole={isError ? 'alert' : 'summary'}
        accessibilityLiveRegion={isError ? 'assertive' : 'polite'}
        style={[
          styles.card,
          shadow(3),
          {
            backgroundColor: p.card,
            borderLeftColor: accentBar,
          },
        ]}
      >
        <ScrollView style={styles.messageScroll} nestedScrollEnabled bounces={false}>
          <Text style={[typeScale.small, styles.message, { color: p.ink }]}>
            {active.message}
          </Text>
        </ScrollView>
        {active.onRetry !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('Retry')}
            onPress={() => {
              const retry = active.onRetry
              ctx.dismiss(active.id)
              retry?.()
            }}
            style={({ pressed }) => [styles.retryBtn, pressed && { opacity: 0.7 }]}
          >
            <Text style={[typeScale.small, { color: p.accent, fontWeight: '600' }]}>{t('Retry')}</Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('Dismiss')}
          onPress={() => ctx.dismiss(active.id)}
          style={({ pressed }) => [styles.dismissBtn, pressed && { opacity: 0.7 }]}
        >
          <Text style={[styles.dismissText, { color: p.ink2 }]}>×</Text>
        </Pressable>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  host: {
    position: 'absolute',
    left: 16,
    right: 16,
    zIndex: 1000,
    elevation: 16,
  },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: radius.card,
    borderLeftWidth: 4,
    paddingLeft: 14,
    paddingRight: 4,
    paddingVertical: 6,
    minHeight: 48,
  },
  messageScroll: {
    flex: 1,
    maxHeight: 120,
  },
  message: {
    paddingVertical: 4,
  },
  retryBtn: {
    minHeight: 44,
    paddingHorizontal: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dismissBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dismissText: {
    fontSize: 20,
    lineHeight: 22,
  },
})
