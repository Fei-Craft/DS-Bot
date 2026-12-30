import { useEffect } from 'react'
import { NativeModules, Platform } from 'react-native'
import * as SystemUI from 'expo-system-ui'
import { syncAndroidSystemBars } from './safe-area-layout.ts'

export { syncAndroidSystemBars }

interface SystemBarsNativeModule {
  setNavigationBarStyle?: (lightBar: boolean) => void
}

let darkNavBarOverrides = 0
let lastThemeLightBar: boolean | null = null

function getSystemBarsModule(): SystemBarsNativeModule | undefined {
  return NativeModules.DsBotSystemBars as SystemBarsNativeModule | undefined
}

export function useAndroidSystemBars(dark: boolean, backgroundColor: string): void {
  useEffect(() => {
    lastThemeLightBar = !dark
    const native = getSystemBarsModule()
    syncAndroidSystemBars({
      dark: dark || darkNavBarOverrides > 0,
      backgroundColor,
      platform: Platform.OS,
      setBackgroundColorAsync: SystemUI.setBackgroundColorAsync,
      setNavigationBarStyle: native?.setNavigationBarStyle?.bind(native),
    })
  }, [dark, backgroundColor])
}

// Forces light navigation bar icons (dark bar appearance) while an always-dark
// translucent modal (such as PhotoViewer) is visible on Android, then restores
// the active theme's navigation bar contrast on close.
export function useAndroidDarkNavigationBar(active: boolean): void {
  useEffect(() => {
    if (Platform.OS !== 'android' || !active) return
    darkNavBarOverrides += 1
    try {
      getSystemBarsModule()?.setNavigationBarStyle?.(false)
    } catch {
      // Ignore on older builds without the native module.
    }
    return () => {
      darkNavBarOverrides = Math.max(0, darkNavBarOverrides - 1)
      if (darkNavBarOverrides === 0 && lastThemeLightBar !== null) {
        try {
          getSystemBarsModule()?.setNavigationBarStyle?.(lastThemeLightBar)
        } catch {
          // Ignore on older builds without the native module.
        }
      }
    }
  }, [active])
}
