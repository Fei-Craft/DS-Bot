import { createContext, useContext, useMemo } from 'react'
import { Modal, Platform, Pressable, StyleSheet, View, type ModalProps, type StyleProp, type ViewStyle } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { InSheet, useInSheet } from '../nav/in-sheet.ts'
import { t } from './i18n.ts'
import { useRootSafeAreaInsets } from './root-safe-area.tsx'
import {
  ALL_SAFE_EDGES,
  NO_APPLIED_EDGES,
  modalTranslucentProps,
  resolveModalContextState,
  resolveModalInsetPadding,
  resolveModalInsets,
  resolveScreenInsets,
  type AppliedEdges,
  type SafeEdge,
  type SafeModalVariant,
} from './safe-area-layout.ts'
import { useTheme } from './tokens.ts'

export { ALL_SAFE_EDGES, InSheet as InSheetContext, useInSheet, type SafeEdge, type SafeModalVariant }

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
  const rootInsets = useRootSafeAreaInsets()
  const inSheet = useInSheet()
  const androidBars = modalTranslucentProps(Platform.OS)
  const variant = props.variant ?? 'custom'
  const includeBottom = props.variant === 'fullscreen' ? Boolean(props.includeBottom) : false
  const resolvedTransparent = props.transparent ?? (variant === 'sheet' || variant === 'card')
  const resolvedStatusBarTranslucent = props.statusBarTranslucent ?? androidBars.statusBarTranslucent
  const resolvedNavBarTranslucent = props.navigationBarTranslucent ?? androidBars.navigationBarTranslucent
  const modalInsets = resolveModalInsets({
    insets,
    rootInsets,
    inSheet,
    platform: Platform.OS,
    presentationStyle: props.presentationStyle,
  })
  const modalContext = resolveModalContextState({
    variant,
    platform: Platform.OS,
    presentationStyle: props.presentationStyle,
    includeBottom,
  })
  const isolateContext = (content: React.ReactNode) => (
    <AppliedEdgesContext.Provider value={modalContext.appliedEdges}>
      <InSheet.Provider value={modalContext.inSheet}>
        {content}
      </InSheet.Provider>
    </AppliedEdgesContext.Provider>
  )

  if (props.variant === 'fullscreen') {
    const {
      children,
      variant: _variant,
      contentStyle,
      backgroundColor,
      includeBottom: _includeBottom,
      transparent: _transparent,
      statusBarTranslucent: _statusBarTranslucent,
      navigationBarTranslucent: _navigationBarTranslucent,
      presentationStyle,
      onRequestClose,
      ...rest
    } = props
    const padding = resolveModalInsetPadding({
      insets: modalInsets,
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
        {isolateContext(
          <View style={[{ flex: 1, backgroundColor: backgroundColor ?? p.main }, padding, contentStyle]}>
            {children}
          </View>,
        )}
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
      insets: modalInsets,
      variant: 'sheet',
      platform: Platform.OS,
      presentationStyle,
      bottomOffset,
    })
    const onDismiss = backdropCloseHandler(onRequestClose)
    return (
      <Modal
        {...rest}
        transparent={resolvedTransparent}
        presentationStyle={presentationStyle}
        statusBarTranslucent={resolvedStatusBarTranslucent}
        navigationBarTranslucent={resolvedNavBarTranslucent}
        onRequestClose={onRequestClose}
      >
        {isolateContext(
          <View style={[styles.sheetBackdrop, { backgroundColor: backdropColor ?? 'rgba(0,0,0,0.35)' }, padding, backdropStyle]}>
            {onDismiss ? (
              <Pressable
                style={StyleSheet.absoluteFill}
                onPress={onDismiss}
                accessibilityRole="button"
                accessibilityLabel={dismissLabel ?? t('Close')}
              />
            ) : null}
            {children}
          </View>,
        )}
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
      insets: modalInsets,
      variant: 'card',
      platform: Platform.OS,
      presentationStyle,
      basePadding,
    })
    const onDismiss = backdropCloseHandler(onRequestClose)
    return (
      <Modal
        {...rest}
        transparent={resolvedTransparent}
        presentationStyle={presentationStyle}
        statusBarTranslucent={resolvedStatusBarTranslucent}
        navigationBarTranslucent={resolvedNavBarTranslucent}
        onRequestClose={onRequestClose}
      >
        {isolateContext(
          <View style={[styles.cardBackdrop, { backgroundColor: backdropColor ?? 'rgba(0,0,0,0.4)' }, padding, backdropStyle]}>
            {onDismiss ? (
              <Pressable
                style={StyleSheet.absoluteFill}
                onPress={onDismiss}
                accessibilityRole="button"
                accessibilityLabel={dismissLabel ?? t('Close')}
              />
            ) : null}
            {children}
          </View>,
        )}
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
      {isolateContext(children)}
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
