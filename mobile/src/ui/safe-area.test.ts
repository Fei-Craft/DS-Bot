import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  ALL_SAFE_EDGES,
  NO_APPLIED_EDGES,
  modalTranslucentProps,
  resolveModalInsetPadding,
  resolveScreenInsets,
  syncAndroidSystemBars,
} from './safe-area-layout.ts'

const ANDROID_PORTRAIT_3BTN = { top: 36, bottom: 48, left: 0, right: 0 }
const ANDROID_LANDSCAPE_CUTOUT = { top: 24, bottom: 24, left: 44, right: 48 }
const IOS_PORTRAIT = { top: 59, bottom: 34, left: 0, right: 0 }
const WEB_ZERO = { top: 0, bottom: 0, left: 0, right: 0 }

test('resolveScreenInsets applies top, bottom, left, and right insets on Android in portrait and landscape', () => {
  const portrait = resolveScreenInsets({
    insets: ANDROID_PORTRAIT_3BTN,
    platform: 'android',
  })
  assert.deepEqual(
    { top: portrait.paddingTop, bottom: portrait.paddingBottom, left: portrait.paddingLeft, right: portrait.paddingRight },
    ANDROID_PORTRAIT_3BTN,
  )
  assert.deepEqual(portrait.nextApplied, { top: true, bottom: true, left: true, right: true })

  const landscape = resolveScreenInsets({
    insets: ANDROID_LANDSCAPE_CUTOUT,
    platform: 'android',
  })
  assert.deepEqual(
    { top: landscape.paddingTop, bottom: landscape.paddingBottom, left: landscape.paddingLeft, right: landscape.paddingRight },
    ANDROID_LANDSCAPE_CUTOUT,
  )
})

test('resolveScreenInsets suppresses top padding inside an iOS pageSheet without dropping bottom or side insets', () => {
  const sheet = resolveScreenInsets({
    insets: IOS_PORTRAIT,
    inSheet: true,
    platform: 'ios',
  })
  assert.equal(sheet.paddingTop, 0)
  assert.equal(sheet.paddingBottom, 34)
  assert.equal(sheet.paddingLeft, 0)
  assert.equal(sheet.paddingRight, 0)
  assert.equal(sheet.nextApplied.top, true)
})

test('resolveScreenInsets avoids double-applying insets when a SafeScreen nests inside a Sheet', () => {
  // Sheet applies top/left/right and delegates bottom to scrollable bodies or nested screens.
  const outer = resolveScreenInsets({
    insets: ANDROID_LANDSCAPE_CUTOUT,
    edges: ['top', 'left', 'right'],
    inSheet: true,
    platform: 'android',
  })
  assert.deepEqual(
    { top: outer.paddingTop, bottom: outer.paddingBottom, left: outer.paddingLeft, right: outer.paddingRight },
    { top: 24, bottom: 0, left: 44, right: 48 },
  )

  // A nested Settings/Manage SafeScreen inside SettingsSheet only adds the missing bottom inset.
  const inner = resolveScreenInsets({
    insets: ANDROID_LANDSCAPE_CUTOUT,
    edges: ALL_SAFE_EDGES,
    applied: outer.nextApplied,
    inSheet: true,
    platform: 'android',
  })
  assert.deepEqual(
    { top: inner.paddingTop, bottom: inner.paddingBottom, left: inner.paddingLeft, right: inner.paddingRight },
    { top: 0, bottom: 24, left: 0, right: 0 },
  )
})

test('resolveScreenInsets leaves Web layout unchanged with zero insets', () => {
  const web = resolveScreenInsets({
    insets: WEB_ZERO,
    applied: NO_APPLIED_EDGES,
    platform: 'web',
  })
  assert.deepEqual(
    { top: web.paddingTop, bottom: web.paddingBottom, left: web.paddingLeft, right: web.paddingRight },
    WEB_ZERO,
  )
})

test('resolveModalInsetPadding and modalTranslucentProps handle Android, iOS, and Web modals', () => {
  assert.deepEqual(modalTranslucentProps('android'), {
    statusBarTranslucent: true,
    navigationBarTranslucent: true,
  })
  assert.deepEqual(modalTranslucentProps('ios'), {})
  assert.deepEqual(modalTranslucentProps('web'), {})

  assert.deepEqual(
    resolveModalInsetPadding({
      insets: ANDROID_LANDSCAPE_CUTOUT,
      variant: 'sheet',
      platform: 'android',
    }),
    { paddingTop: 24, paddingBottom: 36, paddingLeft: 44, paddingRight: 48 },
  )

  assert.deepEqual(
    resolveModalInsetPadding({
      insets: ANDROID_PORTRAIT_3BTN,
      variant: 'card',
      platform: 'android',
    }),
    { paddingTop: 52, paddingBottom: 64, paddingLeft: 16, paddingRight: 16 },
  )

  // Reader pageSheet modal suppresses top padding on iOS but applies insets.top on Android.
  assert.deepEqual(
    resolveModalInsetPadding({
      insets: IOS_PORTRAIT,
      variant: 'fullscreen',
      platform: 'ios',
      presentationStyle: 'pageSheet',
    }),
    { paddingTop: 0, paddingBottom: 0, paddingLeft: 0, paddingRight: 0 },
  )
  assert.deepEqual(
    resolveModalInsetPadding({
      insets: ANDROID_LANDSCAPE_CUTOUT,
      variant: 'fullscreen',
      platform: 'android',
      presentationStyle: 'pageSheet',
    }),
    { paddingTop: 24, paddingBottom: 0, paddingLeft: 44, paddingRight: 48 },
  )
})

test('syncAndroidSystemBars updates root background and nav bar button contrast only on Android', () => {
  const bgCalls: string[] = []
  const navCalls: boolean[] = []

  syncAndroidSystemBars({
    dark: false,
    backgroundColor: '#fcfcfc',
    platform: 'android',
    setBackgroundColorAsync: color => { bgCalls.push(color) },
    setNavigationBarStyle: lightButtons => { navCalls.push(lightButtons) },
  })
  syncAndroidSystemBars({
    dark: true,
    backgroundColor: '#121417',
    platform: 'android',
    setBackgroundColorAsync: color => { bgCalls.push(color) },
    setNavigationBarStyle: lightButtons => { navCalls.push(lightButtons) },
  })
  syncAndroidSystemBars({
    dark: true,
    backgroundColor: '#121417',
    platform: 'ios',
    setBackgroundColorAsync: color => { bgCalls.push(color) },
    setNavigationBarStyle: lightButtons => { navCalls.push(lightButtons) },
  })
  syncAndroidSystemBars({
    dark: false,
    backgroundColor: '#fcfcfc',
    platform: 'web',
    setBackgroundColorAsync: color => { bgCalls.push(color) },
    setNavigationBarStyle: lightButtons => { navCalls.push(lightButtons) },
  })

  assert.deepEqual(bgCalls, ['#fcfcfc', '#121417'])
  // Light theme -> lightButtons=true (dark icons); dark theme -> lightButtons=false (light icons).
  assert.deepEqual(navCalls, [true, false])
})

test('migrated screens and modals use shared safe-area primitives without hardcoded nav-bar offsets', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

  const sheet = read('../nav/sheet.tsx')
  assert.match(sheet, /initialWindowMetrics/)
  assert.match(sheet, /Platform\.OS === 'ios'/)
  assert.match(sheet, /<SafeScreen/)

  const form = read('./form.tsx')
  assert.match(form, /<SafeScreen edges=\{\['top', 'left', 'right'\]\}/)

  const bottomSheet = read('./bottom-sheet.tsx')
  assert.match(bottomSheet, /statusBarTranslucent/)
  assert.match(bottomSheet, /navigationBarTranslucent/)
  assert.match(bottomSheet, /insets\.bottom/)

  const items = read('../screens/chat/items.tsx')
  assert.match(items, /<BottomSheet\s+visible=\{visible\}/)
  assert.match(items, /<SafeModal\s+variant="custom"/)
  assert.doesNotMatch(items, /<Modal[\s>]/)
  assert.doesNotMatch(items, /marginBottom:\s*34/)

  const modelMenu = read('../screens/model-menu.tsx')
  assert.match(modelMenu, /<BottomSheet\s+visible=\{visible\}/)
  assert.doesNotMatch(modelMenu, /<Modal\s/)

  const shell = read('../nav/ShellB.tsx')
  assert.match(shell, /<BottomSheet\s+visible=\{newOpen\}/)

  const releaseNotes = read('./ReleaseNotesModal.tsx')
  assert.match(releaseNotes, /<SafeModal[\s\S]*variant="card"/)

  const chat = read('../screens/Chat.tsx')
  assert.match(chat, /import \{ SafeModal as Modal \} from '\.\.\/ui\/safe-area\.tsx'/)
  assert.match(chat, /<Modal\s+variant="fullscreen"\s+includeBottom\s+visible=\{preview !== null\}/)
  assert.match(chat, /reader:\s*\{\s*flex:\s*1\s*\}/)

  const manage = read('../screens/manage.tsx')
  assert.match(manage, /paddingBottom:\s*PAGE_INSET \+ insets\.bottom/)

  // Only a single ThemeContext-driven useAndroidSystemBars call should exist in App.tsx
  // so toggling dark mode with a custom team theme cannot be overwritten by a parent root effect.
  const app = read('../../App.tsx')
  const barCalls = app.match(/useAndroidSystemBars\(/g) ?? []
  assert.equal(barCalls.length, 1)
  assert.match(app, /function AndroidSystemBarsSync\(\)/)

  // SafeModalProps should be discriminated by variant so fullscreen-only props
  // are not accepted on sheet/card/custom variants, and backdrop presses must not
  // pass GestureResponderEvent into ModalProps['onRequestClose'].
  const safeArea = read('./safe-area.tsx')
  assert.match(safeArea, /export type SafeModalProps =/)
  assert.match(safeArea, /onPress=\{backdropCloseHandler\(onRequestClose\)\}/)
  assert.doesNotMatch(safeArea, /onPress=\{onRequestClose as/)
})
