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

interface SafeModalBaseProps extends Omit<ModalProps, 'children'> {
  children: React.ReactNode
}

export type SafeModalProps =
  | (SafeModalBaseProps & {
      variant?: 'custom'
    })
  | (SafeModalBaseProps & {
      variant: 'fullscreen'
      contentStyle?: StyleProp<ViewStyle>
      backgroundColor?: string
      includeBottom?: boolean
    })
  | (SafeModalBaseProps & {
      variant: 'sheet'
      backdropColor?: string
      backdropStyle?: StyleProp<ViewStyle>
      bottomOffset?: number
      dismissLabel?: string
    })
  | (SafeModalBaseProps & {
      variant: 'card'
      backdropColor?: string
      backdropStyle?: StyleProp<ViewStyle>
      basePadding?: number
      dismissLabel?: string
    })

function backdropCloseHandler(onRequestClose: ModalProps['onRequestClose']): (() => void) | undefined {
  return onRequestClose ? () => { (onRequestClose as () => void)() } : undefined
}

// Shared edge-to-edge modal primitive: enables translucent system bars on
// Android so dimmed backdrops and full-screen modals extend behind the status
// and navigation bars while keeping interactive content inside safe areas.
export function SafeModal(props: SafeModalProps) {
  const { p } = useTheme()
  const insets = useSafeAreaInsets()
  const androidBars = modalTranslucentProps(Platform.OS)
  const variant = props.variant ?? 'custom'
  const resolvedTransparent = props.transparent ?? (variant === 'sheet' || variant === 'card')
  const resolvedStatusBarTranslucent = props.statusBarTranslucent ?? androidBars.statusBarTranslucent
  const resolvedNavBarTranslucent = props.navigationBarTranslucent ?? androidBars.navigationBarTranslucent

  if (props.variant === 'fullscreen') {
    const {
      children,
      variant: _variant,
      contentStyle,
      backgroundColor,
      includeBottom = false,
      transparent: _transparent,
      statusBarTranslucent: _statusBarTranslucent,
      navigationBarTranslucent: _navigationBarTranslucent,
      presentationStyle,
      onRequestClose,
      ...rest
    } = props
    const padding = resolveModalInsetPadding({
      insets,
      variant: 'fullscreen',
      platform: Platform.OS,
      presentationStyle,
      includeBottom,
    })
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

  if (props.variant === 'sheet') {
    const {
      children,
      variant: _variant,
      backdropColor,
      backdropStyle,
      bottomOffset,
      dismissLabel,
      transparent: _transparent,
      statusBarTranslucent: _statusBarTranslucent,
      navigationBarTranslucent: _navigationBarTranslucent,
      presentationStyle,
      onRequestClose,
      ...rest
    } = props
    const padding = resolveModalInsetPadding({
      insets,
      variant: 'sheet',
      platform: Platform.OS,
      presentationStyle,
      bottomOffset,
    })
    return (
      <Modal
        {...rest}
        transparent={resolvedTransparent}
        presentationStyle={presentationStyle}
        statusBarTranslucent={resolvedStatusBarTranslucent}
        navigationBarTranslucent={resolvedNavBarTranslucent}
        onRequestClose={onRequestClose}
      >
        <View style={[styles.sheetBackdrop, { backgroundColor: backdropColor ?? 'rgba(0,0,0,0.35)' }, padding, backdropStyle]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={backdropCloseHandler(onRequestClose)}
            accessibilityLabel={dismissLabel ?? t('Close')}
          />
          {children}
        </View>
      </Modal>
    )
  }

  if (props.variant === 'card') {
    const {
      children,
      variant: _variant,
      backdropColor,
      backdropStyle,
      basePadding,
      dismissLabel,
      transparent: _transparent,
      statusBarTranslucent: _statusBarTranslucent,
      navigationBarTranslucent: _navigationBarTranslucent,
      presentationStyle,
      onRequestClose,
      ...rest
    } = props
    const padding = resolveModalInsetPadding({
      insets,
      variant: 'card',
      platform: Platform.OS,
      presentationStyle,
      basePadding,
    })
    return (
      <Modal
        {...rest}
        transparent={resolvedTransparent}
        presentationStyle={presentationStyle}
        statusBarTranslucent={resolvedStatusBarTranslucent}
        navigationBarTranslucent={resolvedNavBarTranslucent}
        onRequestClose={onRequestClose}
      >
        <View style={[styles.cardBackdrop, { backgroundColor: backdropColor ?? 'rgba(0,0,0,0.4)' }, padding, backdropStyle]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={backdropCloseHandler(onRequestClose)}
            accessibilityLabel={dismissLabel ?? t('Close')}
          />
          {children}
        </View>
      </Modal>
    )
  }

  const {
    children,
    variant: _variant,
    transparent: _transparent,
    statusBarTranslucent: _statusBarTranslucent,
    navigationBarTranslucent: _navigationBarTranslucent,
    presentationStyle,
    onRequestClose,
    ...rest
  } = props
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
