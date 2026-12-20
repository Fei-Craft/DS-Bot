import { useEffect } from 'react'
import { NativeModules, Platform } from 'react-native'
import * as SystemUI from 'expo-system-ui'
import { syncAndroidSystemBars } from './safe-area-layout.ts'

export { syncAndroidSystemBars }

interface SystemBarsNativeModule {
  setNavigationBarStyle?: (lightButtons: boolean) => void
}

export function useAndroidSystemBars(dark: boolean, backgroundColor: string): void {
  useEffect(() => {
    const native = NativeModules.DsBotSystemBars as SystemBarsNativeModule | undefined
    syncAndroidSystemBars({
      dark,
      backgroundColor,
      platform: Platform.OS,
      setBackgroundColorAsync: SystemUI.setBackgroundColorAsync,
      setNavigationBarStyle: native?.setNavigationBarStyle?.bind(native),
    })
  }, [dark, backgroundColor])
}
