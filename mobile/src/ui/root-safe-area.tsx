import { createContext, useContext } from 'react'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { EdgeInsets } from './safe-area-layout.ts'

// Captures the root SafeAreaProvider's live insets so full-window modals
// opened from inside an iOS pageSheet/formSheet (<Sheet>'s nested
// SafeAreaProvider) receive live root-window top/bottom/left/right insets
// across portrait, landscape, and iPad floating sheets instead of launch-frozen
// initialWindowMetrics.
export const RootSafeAreaInsetsContext = createContext<EdgeInsets | null>(null)

export function RootSafeAreaInsetsProvider({ children }: { children: React.ReactNode }) {
  const insets = useSafeAreaInsets()
  return (
    <RootSafeAreaInsetsContext.Provider value={insets}>
      {children}
    </RootSafeAreaInsetsContext.Provider>
  )
}

export const useRootSafeAreaInsets = (): EdgeInsets | null => useContext(RootSafeAreaInsetsContext)
