import { Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { initialWindowMetrics, SafeAreaProvider } from 'react-native-safe-area-context'
import { InSheetContext, SafeScreen, useInSheet } from '../ui/safe-area.tsx'
import { type as typeScale, useTheme } from '../ui/tokens.ts'
export { confirmDanger } from './confirm-danger'
export { useInSheet }

// A page that slides up over the chat (Settings, Needs you, Create new Bot, Create
// group chat). On iOS a page sheet starts below the status bar and needs its own
// SafeAreaProvider seeded with initialWindowMetrics so it measures without a blank
// first frame; on Android and Web it shares the root window metrics directly.
// Bottom inset is left to scrollable sheet bodies or nested SafeScreens.
export function Sheet({ children }: { children: React.ReactNode }) {
  const body = (
    <InSheetContext.Provider value={true}>
      <SafeScreen edges={['top', 'left', 'right']}>{children}</SafeScreen>
    </InSheetContext.Provider>
  )
  if (Platform.OS === 'ios') {
    return <SafeAreaProvider initialMetrics={initialWindowMetrics}>{body}</SafeAreaProvider>
  }
  return body
}

interface HeaderAction { label: string; onPress: () => void; disabled?: boolean; strong?: boolean }

// The sheet's bar: what it is in the middle, the way out on one side and, for a
// form, the action that finishes it on the other.
export function SheetHeader({ title, left, right }: { title: string; left?: HeaderAction; right?: HeaderAction }) {
  const { p } = useTheme()
  const action = (entry: HeaderAction | undefined, align: 'flex-start' | 'flex-end') => (
    <View style={[styles.side, { alignItems: align }]}>
      {entry !== undefined ? (
        <Pressable accessibilityRole="button" disabled={entry.disabled} onPress={entry.onPress} hitSlop={10} style={styles.action}>
          <Text style={[typeScale.settingsRow, { color: entry.disabled ? p.ink3 : entry.strong ? p.accent : p.ink2, fontWeight: entry.strong ? '600' : '400' }]}>{entry.label}</Text>
        </Pressable>
      ) : null}
    </View>
  )
  return (
    <View style={[styles.bar, { borderBottomColor: p.line }]}>
      {Platform.OS === 'ios' ? <View style={[styles.grab, { backgroundColor: p.line2 }]} /> : null}
      <View style={styles.row}>
        {action(left, 'flex-start')}
        <Text style={[typeScale.headerTitle, { color: p.ink, flex: 1, textAlign: 'center' }]} numberOfLines={1}>{title}</Text>
        {action(right, 'flex-end')}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  bar: { borderBottomWidth: StyleSheet.hairlineWidth },
  grab: { alignSelf: 'center', width: 36, height: 5, borderRadius: 3, marginTop: 6 },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 52, paddingHorizontal: 16, gap: 8 },
  side: { minWidth: 72, maxWidth: '34%', flexShrink: 0 },
  action: { minHeight: 44, justifyContent: 'center' },
})
