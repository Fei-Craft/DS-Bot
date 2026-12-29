import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import { radius, type as typeScale, useTheme } from './tokens.ts'

export interface RecoveryStateProps {
  title?: string
  message: string
  tone?: 'danger' | 'muted'
  loading?: boolean
  actionLabel?: string
  onAction?: () => void | Promise<void>
  actionDisabled?: boolean
  secondaryLabel?: string
  onSecondary?: () => void
  backgroundColor?: string
}

export function RecoveryState({
  title,
  message,
  tone = 'danger',
  loading = false,
  actionLabel,
  onAction,
  actionDisabled = false,
  secondaryLabel,
  onSecondary,
  backgroundColor,
}: RecoveryStateProps) {
  const { p } = useTheme()
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const disabled = actionDisabled || busy
  const handlePrimary = useCallback(() => {
    if (onAction === undefined || disabled || inFlight.current) return
    let outcome: void | Promise<void>
    try {
      outcome = onAction()
    } catch (error) {
      console.error('ds-bot: recovery action failed', error)
      return
    }
    if (outcome && typeof (outcome as Promise<void>).then === 'function') {
      inFlight.current = true
      setBusy(true)
      const done = () => {
        inFlight.current = false
        if (alive.current) setBusy(false)
      }
      void (outcome as Promise<void>).then(done, done)
    }
  }, [onAction, disabled])

  const textColor = tone === 'danger' ? p.danger : p.ink3
  const containerBg = backgroundColor ?? p.main

  return (
    <View style={[styles.screen, { backgroundColor: containerBg }]}>
      {loading ? <ActivityIndicator color={p.accent} /> : null}
      {title ? <Text style={[typeScale.headerTitle, styles.title, { color: p.ink }]}>{title}</Text> : null}
      <Text style={[title ? typeScale.small : typeScale.caption, styles.message, { color: textColor }]}>{message}</Text>
      {actionLabel !== undefined && onAction !== undefined ? (
        <Pressable
          accessibilityRole="button"
          disabled={disabled}
          onPress={handlePrimary}
          hitSlop={8}
          style={[styles.primaryBtn, { backgroundColor: p.accent, opacity: disabled ? 0.55 : 1 }]}
        >
          <Text style={[typeScale.settingsRow, styles.primaryText, { color: p.accentInk }]}>{actionLabel}</Text>
        </Pressable>
      ) : null}
      {secondaryLabel !== undefined && onSecondary !== undefined ? (
        <Pressable
          accessibilityRole="button"
          onPress={onSecondary}
          hitSlop={8}
          style={styles.secondaryBtn}
        >
          <Text style={[typeScale.caption, { color: p.accent }]}>{secondaryLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  title: { textAlign: 'center' },
  message: { textAlign: 'center', maxWidth: 360 },
  primaryBtn: { minHeight: 44, paddingHorizontal: 20, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  primaryText: { fontWeight: '600' },
  secondaryBtn: { minHeight: 44, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
})
