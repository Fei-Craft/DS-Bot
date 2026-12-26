import { createContext, useContext, useMemo } from 'react'
import { Modal, Platform, Pressable, StyleSheet, View, type ModalProps, type StyleProp, type ViewStyle } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { t } from './i18n.ts'
import {
  ALL_SAFE_EDGES,
  NO_APPLIED_EDGES,
  modalTranslucentProps,
  resolveModalInsetPadding,
  resolveScreenInsets,
  type AppliedEdges,
  type SafeEdge,
  type SafeModalVariant,
} from './safe-area-layout.ts'
import { useTheme } from './tokens.ts'

export { ALL_SAFE_EDGES, type SafeEdge, type SafeModalVariant }

// Tracks whether the current subtree lives inside a modal Sheet (iOS pageSheet
// starts below the status bar; Android covers the full screen).
export const InSheetContext = createContext(false)
export const useInSheet = () => useContext(InSheetContext)

// Tracks which safe-area edges an enclosing SafeScreen/Sheet has already padded
// so nested screens never double-apply bottom or horizontal insets.
const AppliedEdgesContext = createContext<AppliedEdges>(NO_APPLIED_EDGES)

export function SafeScreen({
  children,
  edges = ALL_SAFE_EDGES,
  backgroundColor,
  style,
}: {
  children: React.ReactNode
  edges?: readonly SafeEdge[]
  backgroundColor?: string
  style?: StyleProp<ViewStyle>
}) {
  const { p } = useTheme()
  const insets = useSafeAreaInsets()
  const inSheet = useInSheet()
  const applied = useContext(AppliedEdgesContext)
  const resolved = resolveScreenInsets({
    insets,
    edges,
    applied,
    inSheet,
    platform: Platform.OS,
  })
  const nextApplied = useMemo(
    () => resolved.nextApplied,
    [resolved.nextApplied.top, resolved.nextApplied.bottom, resolved.nextApplied.left, resolved.nextApplied.right],
  )
  return (
    <AppliedEdgesContext.Provider value={nextApplied}>
      <View
        style={[
          {
            flex: 1,
            backgroundColor: backgroundColor ?? p.main,
            paddingTop: resolved.paddingTop,
            paddingBottom: resolved.paddingBottom,
            paddingLeft: resolved.paddingLeft,
            paddingRight: resolved.paddingRight,
          },
          style,
        ]}
      >
        {children}
      </View>
    </AppliedEdgesContext.Provider>
  )
}

export interface SafeModalProps extends Omit<ModalProps, 'children'> {
  children: React.ReactNode
  variant?: SafeModalVariant
  backdropColor?: string
  backdropStyle?: StyleProp<ViewStyle>
  contentStyle?: StyleProp<ViewStyle>
  backgroundColor?: string
  basePadding?: number
  bottomOffset?: number
  includeBottom?: boolean
  dismissLabel?: string
}

// Shared edge-to-edge modal primitive: enables translucent system bars on
// Android so dimmed backdrops and full-screen modals extend behind the status
// and navigation bars while keeping interactive content inside safe areas.
export function SafeModal({
  children,
  variant = 'custom',
  backdropColor,
  backdropStyle,
  contentStyle,
  backgroundColor,
  basePadding,
  bottomOffset,
  includeBottom = false,
  dismissLabel,
  transparent,
  statusBarTranslucent,
  navigationBarTranslucent,
  presentationStyle,
  onRequestClose,
  ...rest
}: SafeModalProps) {
  const { p } = useTheme()
  const insets = useSafeAreaInsets()
  const androidBars = modalTranslucentProps(Platform.OS)
  const resolvedTransparent = transparent ?? (variant === 'sheet' || variant === 'card')
  const resolvedStatusBarTranslucent = statusBarTranslucent ?? androidBars.statusBarTranslucent
  const resolvedNavBarTranslucent = navigationBarTranslucent ?? androidBars.navigationBarTranslucent

  if (variant === 'custom') {
    return (
      <Modal
        {...rest}
        transparent={resolvedTransparent}
        presentationStyle={presentationStyle}
        statusBarTranslucent={resolvedStatusBarTranslucent}
        navigationBarTranslucent={resolvedNavBarTranslucent}
        onRequestClose={onRequestClose}
      >
        {children}
      </Modal>
    )
  }

  const padding = resolveModalInsetPadding({
    insets,
    variant,
    platform: Platform.OS,
    presentationStyle,
    basePadding,
    bottomOffset,
    includeBottom,
  })

  if (variant === 'fullscreen') {
    return (
      <Modal
        {...rest}
        transparent={resolvedTransparent}
        presentationStyle={presentationStyle}
        statusBarTranslucent={resolvedStatusBarTranslucent}
        navigationBarTranslucent={resolvedNavBarTranslucent}
        onRequestClose={onRequestClose}
      >
        <View style={[{ flex: 1, backgroundColor: backgroundColor ?? p.main }, padding, contentStyle]}>
          {children}
        </View>
      </Modal>
    )
  }

  const defaultScrim = variant === 'card' ? 'rgba(0,0,0,0.4)' : 'rgba(0,0,0,0.35)'
  const containerLayout = variant === 'card' ? styles.cardBackdrop : styles.sheetBackdrop

  return (
    <Modal
      {...rest}
      transparent={resolvedTransparent}
      presentationStyle={presentationStyle}
      statusBarTranslucent={resolvedStatusBarTranslucent}
      navigationBarTranslucent={resolvedNavBarTranslucent}
      onRequestClose={onRequestClose}
    >
      <View style={[containerLayout, { backgroundColor: backdropColor ?? defaultScrim }, padding, backdropStyle]}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onRequestClose as (() => void) | undefined}
          accessibilityLabel={dismissLabel ?? t('Close')}
        />
        {children}
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  sheetBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  cardBackdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
})
