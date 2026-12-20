export type SafeEdge = 'top' | 'bottom' | 'left' | 'right'

export interface EdgeInsets {
  top: number
  bottom: number
  left: number
  right: number
}

export interface AppliedEdges {
  top: boolean
  bottom: boolean
  left: boolean
  right: boolean
}

export const NO_APPLIED_EDGES: AppliedEdges = {
  top: false,
  bottom: false,
  left: false,
  right: false,
}

export const ALL_SAFE_EDGES: readonly SafeEdge[] = ['top', 'bottom', 'left', 'right']

export interface ScreenInsetResult {
  paddingTop: number
  paddingBottom: number
  paddingLeft: number
  paddingRight: number
  nextApplied: AppliedEdges
}

// Compute safe-area padding for a screen wrapper without double-applying any
// edge already inset by an enclosing Sheet/SafeScreen or an iOS pageSheet.
export function resolveScreenInsets({
  insets,
  edges = ALL_SAFE_EDGES,
  applied = NO_APPLIED_EDGES,
  inSheet = false,
  platform,
}: {
  insets: EdgeInsets
  edges?: readonly SafeEdge[]
  applied?: AppliedEdges
  inSheet?: boolean
  platform: string
}): ScreenInsetResult {
  const wantTop = edges.includes('top')
  const wantBottom = edges.includes('bottom')
  const wantLeft = edges.includes('left')
  const wantRight = edges.includes('right')

  // An iOS pageSheet starts below the status bar, so its top edge never needs
  // status-bar padding even before any nested SafeScreen renders.
  const suppressTop = applied.top || (inSheet && platform === 'ios')
  const applyTop = wantTop && !suppressTop
  const applyBottom = wantBottom && !applied.bottom
  const applyLeft = wantLeft && !applied.left
  const applyRight = wantRight && !applied.right

  return {
    paddingTop: applyTop ? insets.top : 0,
    paddingBottom: applyBottom ? insets.bottom : 0,
    paddingLeft: applyLeft ? insets.left : 0,
    paddingRight: applyRight ? insets.right : 0,
    nextApplied: {
      top: applied.top || applyTop || (inSheet && platform === 'ios'),
      bottom: applied.bottom || applyBottom,
      left: applied.left || applyLeft,
      right: applied.right || applyRight,
    },
  }
}

export type SafeModalVariant = 'sheet' | 'card' | 'fullscreen' | 'custom'

export interface ModalPadding {
  paddingTop: number
  paddingBottom: number
  paddingLeft: number
  paddingRight: number
}

export function resolveModalInsetPadding({
  insets,
  variant,
  platform,
  presentationStyle,
  basePadding,
  bottomOffset,
  includeBottom,
}: {
  insets: EdgeInsets
  variant: Exclude<SafeModalVariant, 'custom'>
  platform: string
  presentationStyle?: string
  basePadding?: number
  bottomOffset?: number
  includeBottom?: boolean
}): ModalPadding {
  if (variant === 'sheet') {
    const gap = bottomOffset ?? 12
    return {
      paddingTop: insets.top,
      paddingBottom: insets.bottom + gap,
      paddingLeft: insets.left,
      paddingRight: insets.right,
    }
  }
  if (variant === 'card') {
    const pad = basePadding ?? 16
    return {
      paddingTop: insets.top + pad,
      paddingBottom: insets.bottom + pad,
      paddingLeft: insets.left + pad,
      paddingRight: insets.right + pad,
    }
  }
  // Fullscreen / iOS pageSheet modal: suppress top inset inside iOS pageSheet
  // since UIKit already places the sheet below the status bar.
  const suppressTop = platform === 'ios' && presentationStyle === 'pageSheet'
  return {
    paddingTop: suppressTop ? 0 : insets.top,
    paddingBottom: includeBottom ? insets.bottom : 0,
    paddingLeft: insets.left,
    paddingRight: insets.right,
  }
}

export function modalTranslucentProps(platform: string): {
  statusBarTranslucent?: boolean
  navigationBarTranslucent?: boolean
} {
  if (platform !== 'android') return {}
  return {
    statusBarTranslucent: true,
    navigationBarTranslucent: true,
  }
}

// Pure coordinator for Android root window background and navigation-bar button
// contrast. Lives here (with zero react-native imports) so node --test can cover it.
export function syncAndroidSystemBars({
  dark,
  backgroundColor,
  platform,
  setBackgroundColorAsync,
  setNavigationBarStyle,
}: {
  dark: boolean
  backgroundColor: string
  platform: string
  setBackgroundColorAsync: (color: string) => Promise<void> | void
  setNavigationBarStyle?: (lightButtons: boolean) => void
}): void {
  if (platform !== 'android') return
  try {
    void Promise.resolve(setBackgroundColorAsync(backgroundColor)).catch(() => {})
  } catch {
    // Best-effort sync must never crash app startup.
  }
  try {
    // Android's WindowInsetsControllerCompat.isAppearanceLightNavigationBars
    // uses true for dark icons on a light background and false for light icons
    // on a dark background.
    setNavigationBarStyle?.(!dark)
  } catch {
    // Ignore when running on older builds without the native module.
  }
}
