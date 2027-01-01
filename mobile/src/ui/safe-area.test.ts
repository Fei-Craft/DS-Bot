import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import {
  ALL_SAFE_EDGES,
  NO_APPLIED_EDGES,
  modalTranslucentProps,
  resolveModalContextState,
  resolveModalInsetPadding,
  resolveModalInsets,
  resolveScreenInsets,
  syncAndroidSystemBars,
  type EdgeInsets,
} from './safe-area-layout.ts'

const ANDROID_PORTRAIT_3BTN = { top: 36, bottom: 48, left: 0, right: 0 }
const ANDROID_LANDSCAPE_CUTOUT = { top: 24, bottom: 24, left: 44, right: 48 }
const IOS_PORTRAIT = { top: 59, bottom: 34, left: 0, right: 0 }
const WEB_ZERO = { top: 0, bottom: 0, left: 0, right: 0 }

type VNode = { type: unknown; props: Record<string, any> }
const jsx = (type: unknown, props: Record<string, any>) => ({ type, props })
const isVNode = (value: unknown): value is VNode => typeof value === 'object' && value !== null && 'props' in value

function loadSafeAreaModule({
  platform,
  insets,
  rootInsets = null,
}: {
  platform: 'android' | 'ios' | 'web'
  insets: EdgeInsets
  rootInsets?: EdgeInsets | null
}) {
  const contextStacks = new Map<symbol, unknown[]>()
  const createContext = <T,>(defaultValue: T) => {
    const id = Symbol('context')
    const Provider = { __contextProvider: id }
    return { __contextId: id, _defaultValue: defaultValue, Provider }
  }
  const useContext = <T,>(ctx: { __contextId: symbol; _defaultValue: T }): T => {
    const stack = contextStacks.get(ctx.__contextId)
    return stack && stack.length > 0 ? (stack[stack.length - 1] as T) : ctx._defaultValue
  }

  const react = {
    createContext,
    useContext,
    useMemo: <T,>(fn: () => T) => fn(),
  }

  const inSheetCtx = createContext(false)
  const inSheetMod = {
    InSheet: inSheetCtx,
    useInSheet: () => useContext(inSheetCtx),
  }

  let currentInsets = insets
  const rootSafeAreaExports: Record<string, any> = {}
  const rootSafeAreaSource = readFileSync(new URL('./root-safe-area.tsx', import.meta.url), 'utf8')
  runInNewContext(
    ts.transpileModule(rootSafeAreaSource, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText,
    {
      exports: rootSafeAreaExports,
      require: (name: string) => ({
        'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
        react,
        'react-native-safe-area-context': {
          useSafeAreaInsets: () => currentInsets,
        },
      } as Record<string, unknown>)[name] ?? {},
    },
  )

  const layoutMod = {
    ALL_SAFE_EDGES,
    NO_APPLIED_EDGES,
    modalTranslucentProps,
    resolveModalContextState,
    resolveModalInsetPadding,
    resolveModalInsets,
    resolveScreenInsets,
  }

  const exportsObj: Record<string, any> = {}
  const source = readFileSync(new URL('./safe-area.tsx', import.meta.url), 'utf8')
  runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText,
    {
      exports: exportsObj,
      require: (name: string) => ({
        'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
        react,
        'react-native': {
          Modal: 'Modal',
          Platform: { OS: platform },
          Pressable: 'Pressable',
          StyleSheet: { create: (styles: unknown) => styles, absoluteFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 } },
          View: 'View',
        },
        'react-native-safe-area-context': {
          useSafeAreaInsets: () => currentInsets,
        },
        '../nav/in-sheet.ts': inSheetMod,
        './i18n.ts': { t: (s: string) => s },
        './root-safe-area.tsx': rootSafeAreaExports,
        './safe-area-layout.ts': layoutMod,
        './tokens.ts': { useTheme: () => ({ p: { main: '#111111', sidebar: '#222222', line2: '#333333' }, dark: false }) },
      } as Record<string, unknown>)[name] ?? {},
    },
  )

  const renderTree = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(renderTree).filter(v => v !== null && v !== undefined && typeof v !== 'boolean')
    if (!isVNode(value)) return value
    if (typeof value.type === 'object' && value.type !== null && '__contextProvider' in value.type) {
      const id = (value.type as { __contextProvider: symbol }).__contextProvider
      const stack = contextStacks.get(id) ?? []
      stack.push(value.props.value)
      contextStacks.set(id, stack)
      try {
        return renderTree(value.props.children)
      } finally {
        stack.pop()
      }
    }
    if (typeof value.type === 'function') {
      return renderTree((value.type as (props: Record<string, any>) => unknown)(value.props))
    }
    return {
      type: value.type,
      props: {
        ...value.props,
        children: value.props.children === undefined ? undefined : renderTree(value.props.children),
      },
    }
  }

  const flattenNodes = (value: unknown): VNode[] => {
    if (Array.isArray(value)) return value.flatMap(flattenNodes)
    if (!isVNode(value)) return []
    return [value, ...flattenNodes(value.props.children)]
  }

  const withRootInsets = (node: unknown) =>
    rootInsets === null
      ? node
      : jsx(rootSafeAreaExports.RootSafeAreaInsetsContext.Provider, { value: rootInsets, children: node })

  return {
    SafeScreen: exportsObj.SafeScreen,
    SafeModal: exportsObj.SafeModal,
    RootSafeAreaInsetsProvider: rootSafeAreaExports.RootSafeAreaInsetsProvider,
    RootSafeAreaInsetsContext: rootSafeAreaExports.RootSafeAreaInsetsContext,
    InSheet: inSheetCtx,
    useInSheet: inSheetMod.useInSheet,
    setInsets: (next: EdgeInsets) => { currentInsets = next },
    renderTree: (node: unknown) => renderTree(withRootInsets(node)),
    renderRawTree: renderTree,
    flattenNodes,
    react,
    inSheetMod,
    safeAreaMod: exportsObj,
  }
}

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

  const announcements = read('./AnnouncementModal.tsx')
  assert.match(announcements, /<SafeModal[\s\S]*variant="card"/)
  assert.doesNotMatch(announcements, /<Modal[\s>]/)

  const chat = read('../screens/Chat.tsx')
  assert.match(chat, /import \{ SafeModal as Modal \} from '\.\.\/ui\/safe-area\.tsx'/)
  assert.match(chat, /<Modal\s+variant="fullscreen"\s+includeBottom\s+visible=\{preview !== null\}/)
  assert.match(chat, /reader:\s*\{\s*flex:\s*1\s*\}/)

  const manage = read('../screens/manage.tsx')
  assert.match(manage, /paddingBottom:\s*PAGE_INSET \+ insets\.bottom/)
  const newBotSlice = manage.slice(manage.indexOf('export function NewBot'), manage.indexOf('export function NewGroup'))
  assert.doesNotMatch(newBotSlice, /useSafeAreaInsets\(/)
  const newGroupSlice = manage.slice(manage.indexOf('export function NewGroup'), manage.indexOf('export function BotDetails'))
  assert.doesNotMatch(newGroupSlice, /useSafeAreaInsets\(/)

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
  assert.doesNotMatch(safeArea, /onPress=\{onRequestClose as/)
})

test('SafeScreen render tree deduplicates insets across nested SafeScreen via AppliedEdgesContext', () => {
  const { SafeScreen, renderTree, flattenNodes } = loadSafeAreaModule({
    platform: 'android',
    insets: ANDROID_LANDSCAPE_CUTOUT,
  })
  const tree = renderTree(
    jsx(SafeScreen, {
      edges: ['top', 'left', 'right'],
      children: jsx(SafeScreen, {
        children: jsx('Child', {}),
      }),
    }),
  )
  const views = flattenNodes(tree).filter(n => n.type === 'View')
  assert.equal(views.length, 2)
  assert.deepEqual(
    {
      paddingTop: views[0].props.style[0].paddingTop,
      paddingBottom: views[0].props.style[0].paddingBottom,
      paddingLeft: views[0].props.style[0].paddingLeft,
      paddingRight: views[0].props.style[0].paddingRight,
    },
    { paddingTop: 24, paddingBottom: 0, paddingLeft: 44, paddingRight: 48 },
  )
  assert.deepEqual(
    {
      paddingTop: views[1].props.style[0].paddingTop,
      paddingBottom: views[1].props.style[0].paddingBottom,
      paddingLeft: views[1].props.style[0].paddingLeft,
      paddingRight: views[1].props.style[0].paddingRight,
    },
    { paddingTop: 0, paddingBottom: 24, paddingLeft: 0, paddingRight: 0 },
  )
})

test('SafeModal forwards Android translucent props, orders backdrop Pressable before children, and guards missing onRequestClose', () => {
  const android = loadSafeAreaModule({
    platform: 'android',
    insets: ANDROID_PORTRAIT_3BTN,
  })
  const closeCalls: unknown[][] = []
  const withClose = android.renderTree(
    jsx(android.SafeModal, {
      variant: 'card',
      visible: true,
      onRequestClose: (...args: unknown[]) => { closeCalls.push(args) },
      children: jsx('CardBody', {}),
    }),
  ) as VNode
  assert.equal(withClose.type, 'Modal')
  assert.equal(withClose.props.transparent, true)
  assert.equal(withClose.props.statusBarTranslucent, true)
  assert.equal(withClose.props.navigationBarTranslucent, true)

  const backdrop = withClose.props.children as VNode
  assert.equal(backdrop.type, 'View')
  assert.equal(Array.isArray(backdrop.props.children), true)
  assert.equal(backdrop.props.children[0].type, 'Pressable')
  assert.equal(backdrop.props.children[0].props.accessibilityRole, 'button')
  assert.equal(backdrop.props.children[0].props.accessibilityLabel, 'Close')
  assert.equal(backdrop.props.children[1].type, 'CardBody')

  // Pressing the backdrop must not leak GestureResponderEvent into onRequestClose.
  backdrop.props.children[0].props.onPress({ nativeEvent: { locationX: 1 } })
  assert.deepEqual(closeCalls, [[]])

  // Without onRequestClose, no interactive Close Pressable should be rendered.
  const withoutClose = android.renderTree(
    jsx(android.SafeModal, {
      variant: 'sheet',
      visible: true,
      children: jsx('SheetBody', {}),
    }),
  ) as VNode
  const sheetBackdrop = withoutClose.props.children as VNode
  const pressables = android.flattenNodes(sheetBackdrop).filter(n => n.type === 'Pressable')
  assert.equal(pressables.length, 0)
})

test('SafeModal isolates AppliedEdgesContext and InSheet across modal windows and uses live root insets in iOS sheets', () => {
  const iosFromSheet = loadSafeAreaModule({
    platform: 'ios',
    insets: { top: 0, bottom: 34, left: 0, right: 0 },
    rootInsets: IOS_PORTRAIT,
  })

  // 1. Non-sheet card modal opened from inside an iOS pageSheet (where sheet insets.top === 0)
  // reads live rootInsets so it clears the status bar / Dynamic Island in portrait.
  const cardTree = iosFromSheet.renderTree(
    jsx(iosFromSheet.InSheet.Provider, {
      value: true,
      children: jsx(iosFromSheet.SafeModal, {
        variant: 'card',
        visible: true,
        children: jsx('CardBody', {}),
      }),
    }),
  ) as VNode
  assert.equal(cardTree.props.statusBarTranslucent, undefined)
  assert.equal(cardTree.props.navigationBarTranslucent, undefined)
  const cardBackdrop = cardTree.props.children as VNode
  assert.equal(cardBackdrop.props.style[2].paddingTop, IOS_PORTRAIT.top + 16)

  // 2. iOS landscape: both outside Sheet (inSheet=false) and inside Sheet (inSheet=true),
  // non-sheet modals use live landscape insets (top=0, left=44, right=44) instead of stale portrait launch metrics.
  const iosLandscapeRoot = { top: 0, bottom: 21, left: 44, right: 44 }
  const iosLandscapeSheet = { top: 0, bottom: 21, left: 0, right: 0 }
  assert.deepEqual(
    resolveModalInsets({
      insets: iosLandscapeRoot,
      rootInsets: iosLandscapeRoot,
      inSheet: false,
      platform: 'ios',
    }),
    iosLandscapeRoot,
  )
  assert.deepEqual(
    resolveModalInsets({
      insets: iosLandscapeSheet,
      rootInsets: iosLandscapeRoot,
      inSheet: true,
      platform: 'ios',
    }),
    iosLandscapeRoot,
  )
  assert.deepEqual(
    resolveModalInsets({
      insets: { top: 0, bottom: 34, left: 0, right: 0 },
      rootInsets: IOS_PORTRAIT,
      inSheet: true,
      platform: 'ios',
    }),
    IOS_PORTRAIT,
  )
  for (const sheetPresentation of ['pageSheet', 'formSheet'] as const) {
    assert.deepEqual(
      resolveModalInsets({
        insets: iosLandscapeSheet,
        rootInsets: iosLandscapeRoot,
        inSheet: true,
        platform: 'ios',
        presentationStyle: sheetPresentation,
      }),
      iosLandscapeSheet,
    )
    assert.deepEqual(
      resolveModalInsetPadding({
        insets: IOS_PORTRAIT,
        variant: 'fullscreen',
        platform: 'ios',
        presentationStyle: sheetPresentation,
      }),
      { paddingTop: 0, paddingBottom: 0, paddingLeft: 0, paddingRight: 0 },
    )
    assert.equal(
      resolveModalContextState({
        variant: 'fullscreen',
        platform: 'ios',
        presentationStyle: sheetPresentation,
      }).inSheet,
      true,
    )
  }

  // Render-tree verification for inSheet=true + iOS landscape across card, sheet, fullscreen, and formSheet.
  const iosLandscapeInSheetMod = loadSafeAreaModule({
    platform: 'ios',
    insets: iosLandscapeSheet,
    rootInsets: iosLandscapeRoot,
  })
  const inSheetLandscapeCard = iosLandscapeInSheetMod.renderTree(
    jsx(iosLandscapeInSheetMod.InSheet.Provider, {
      value: true,
      children: jsx(iosLandscapeInSheetMod.SafeModal, {
        variant: 'card',
        visible: true,
        children: jsx('CardBody', {}),
      }),
    }),
  ) as VNode
  assert.deepEqual((inSheetLandscapeCard.props.children as VNode).props.style[2], {
    paddingTop: 16,
    paddingBottom: 21 + 16,
    paddingLeft: 44 + 16,
    paddingRight: 44 + 16,
  })

  const inSheetLandscapeSheet = iosLandscapeInSheetMod.renderTree(
    jsx(iosLandscapeInSheetMod.InSheet.Provider, {
      value: true,
      children: jsx(iosLandscapeInSheetMod.SafeModal, {
        variant: 'sheet',
        visible: true,
        children: jsx('SheetBody', {}),
      }),
    }),
  ) as VNode
  assert.deepEqual((inSheetLandscapeSheet.props.children as VNode).props.style[2], {
    paddingTop: 0,
    paddingBottom: 21 + 12,
    paddingLeft: 44,
    paddingRight: 44,
  })

  const inSheetLandscapeFullscreen = iosLandscapeInSheetMod.renderTree(
    jsx(iosLandscapeInSheetMod.InSheet.Provider, {
      value: true,
      children: jsx(iosLandscapeInSheetMod.SafeModal, {
        variant: 'fullscreen',
        includeBottom: true,
        visible: true,
        children: jsx('PreviewBody', {}),
      }),
    }),
  ) as VNode
  assert.deepEqual((inSheetLandscapeFullscreen.props.children as VNode).props.style[1], {
    paddingTop: 0,
    paddingBottom: 21,
    paddingLeft: 44,
    paddingRight: 44,
  })

  const inSheetLandscapeFormSheet = iosLandscapeInSheetMod.renderTree(
    jsx(iosLandscapeInSheetMod.InSheet.Provider, {
      value: true,
      children: jsx(iosLandscapeInSheetMod.SafeModal, {
        variant: 'fullscreen',
        presentationStyle: 'formSheet',
        visible: true,
        children: jsx('FormSheetBody', {}),
      }),
    }),
  ) as VNode
  assert.deepEqual((inSheetLandscapeFormSheet.props.children as VNode).props.style[1], {
    paddingTop: 0,
    paddingBottom: 0,
    paddingLeft: 0,
    paddingRight: 0,
  })

  // iPad floating pageSheet reports bottom=0 inside Sheet, while root window has bottom=20.
  const ipadRoot = { top: 24, bottom: 20, left: 0, right: 0 }
  const ipadFloatingSheet = { top: 0, bottom: 0, left: 0, right: 0 }
  const ipadInSheetMod = loadSafeAreaModule({
    platform: 'ios',
    insets: ipadFloatingSheet,
    rootInsets: ipadRoot,
  })
  const ipadSheetModal = ipadInSheetMod.renderTree(
    jsx(ipadInSheetMod.InSheet.Provider, {
      value: true,
      children: jsx(ipadInSheetMod.SafeModal, {
        variant: 'sheet',
        visible: true,
        children: jsx('SheetBody', {}),
      }),
    }),
  ) as VNode
  assert.deepEqual((ipadSheetModal.props.children as VNode).props.style[2], {
    paddingTop: 24,
    paddingBottom: 20 + 12,
    paddingLeft: 0,
    paddingRight: 0,
  })

  // 3. pageSheet fullscreen modal still suppresses top padding on iOS.
  const pageSheetTree = iosFromSheet.renderTree(
    jsx(iosFromSheet.SafeModal, {
      variant: 'fullscreen',
      presentationStyle: 'pageSheet',
      visible: true,
      children: jsx('ReaderBody', {}),
    }),
  ) as VNode
  const pageSheetContainer = pageSheetTree.props.children as VNode
  assert.equal(pageSheetContainer.props.style[1].paddingTop, 0)

  // 4. variant="custom" resets AppliedEdgesContext & InSheet so nested SafeScreen applies full insets.
  const android = loadSafeAreaModule({
    platform: 'android',
    insets: ANDROID_LANDSCAPE_CUTOUT,
  })
  let observedInSheet: boolean | null = null
  const InSheetProbe = () => {
    observedInSheet = android.useInSheet()
    return jsx('Probe', {})
  }
  const customModalTree = android.renderTree(
    jsx(android.InSheet.Provider, {
      value: true,
      children: jsx(android.SafeScreen, {
        edges: ['top', 'left', 'right'],
        children: jsx(android.SafeModal, {
          variant: 'custom',
          visible: true,
          children: jsx(android.SafeScreen, {
            children: jsx(InSheetProbe, {}),
          }),
        }),
      }),
    }),
  )
  assert.equal(observedInSheet, false)
  const customViews = android.flattenNodes(customModalTree).filter(n => n.type === 'View')
  const innerCustomView = customViews[customViews.length - 1]
  assert.deepEqual(
    {
      paddingTop: innerCustomView.props.style[0].paddingTop,
      paddingBottom: innerCustomView.props.style[0].paddingBottom,
      paddingLeft: innerCustomView.props.style[0].paddingLeft,
      paddingRight: innerCustomView.props.style[0].paddingRight,
    },
    { paddingTop: 24, paddingBottom: 24, paddingLeft: 44, paddingRight: 48 },
  )

  // 5. variant="fullscreen" marks applied edges so nested SafeScreen only adds unapplied bottom inset.
  const fullscreenModalTree = android.renderTree(
    jsx(android.SafeModal, {
      variant: 'fullscreen',
      visible: true,
      children: jsx(android.SafeScreen, {
        children: jsx('Inner', {}),
      }),
    }),
  )
  const fullscreenViews = android.flattenNodes(fullscreenModalTree).filter(n => n.type === 'View')
  const innerFullscreenView = fullscreenViews[fullscreenViews.length - 1]
  assert.deepEqual(
    {
      paddingTop: innerFullscreenView.props.style[0].paddingTop,
      paddingBottom: innerFullscreenView.props.style[0].paddingBottom,
      paddingLeft: innerFullscreenView.props.style[0].paddingLeft,
      paddingRight: innerFullscreenView.props.style[0].paddingRight,
    },
    { paddingTop: 0, paddingBottom: 24, paddingLeft: 0, paddingRight: 0 },
  )
})

test('Sheet render tree skips nested SafeAreaProvider on Android and seeds initialMetrics on iOS', () => {
  const loadSheet = (platform: 'android' | 'ios', insets: EdgeInsets) => {
    const mod = loadSafeAreaModule({ platform, insets })
    const sheetExports: Record<string, any> = {}
    const source = readFileSync(new URL('../nav/sheet.tsx', import.meta.url), 'utf8')
    runInNewContext(
      ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
      }).outputText,
      {
        exports: sheetExports,
        require: (name: string) => ({
          'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
          'react-native': {
            KeyboardAvoidingView: 'KeyboardAvoidingView',
            Platform: { OS: platform },
            StyleSheet: { create: (styles: unknown) => styles },
            Text: 'Text',
            View: 'View',
          },
          'react-native-safe-area-context': {
            initialWindowMetrics: { insets: IOS_PORTRAIT },
            SafeAreaProvider: 'SafeAreaProvider',
          },
          '../ui/press.tsx': { Press: 'Press' },
          '../ui/safe-area.tsx': mod.safeAreaMod,
          '../ui/top-bar.tsx': { TopBar: 'TopBar' },
          '../ui/tokens.ts': { type: { settingsRow: {} }, useTheme: () => ({ p: { main: '#111', sidebar: '#222', line2: '#333', ink3: '#888', accent: '#06f' }, dark: false }) },
          './in-sheet.ts': mod.inSheetMod,
          './confirm-danger': { confirmDanger: () => {} },
        } as Record<string, unknown>)[name] ?? {},
      },
    )
    return { ...mod, Sheet: sheetExports.Sheet }
  }

  const androidSheet = loadSheet('android', ANDROID_LANDSCAPE_CUTOUT)
  const androidTree = androidSheet.renderRawTree(jsx(androidSheet.Sheet, { children: jsx('Body', {}) }))
  const androidNodes = androidSheet.flattenNodes(androidTree)
  assert.equal(androidNodes.some(n => n.type === 'SafeAreaProvider'), false)
  const androidView = androidNodes.find(n => n.type === 'View')!
  assert.equal(androidView.props.style[0].paddingTop, 24)
  assert.equal(androidView.props.style[0].paddingBottom, 0)
  assert.equal(androidView.props.style[0].paddingLeft, 44)
  assert.equal(androidView.props.style[0].paddingRight, 48)
  assert.equal(androidNodes.some(n => n.type === 'KeyboardAvoidingView' && n.props.behavior === 'padding'), true)

  const iosSheet = loadSheet('ios', IOS_PORTRAIT)
  const iosTree = iosSheet.renderRawTree(jsx(iosSheet.Sheet, { children: jsx('Body', {}) })) as VNode
  assert.equal(iosTree.type, 'SafeAreaProvider')
  assert.deepEqual(iosTree.props.initialMetrics, { insets: IOS_PORTRAIT })
  const iosViews = iosSheet.flattenNodes(iosTree).filter(n => n.type === 'View')
  // Outer SafeScreen inside iOS Sheet suppresses top inset because UIKit pageSheet starts below the status bar.
  assert.equal(iosViews[0].props.style[0].paddingTop, 0)
  assert.equal(iosViews[0].props.style[0].paddingBottom, 0)
})

test('useAndroidDarkNavigationBar forces light icons while active on Android and restores theme polarity on cleanup', () => {
  const cleanups: (() => void)[] = []
  const navCalls: boolean[] = []
  const bgCalls: string[] = []
  const exportsObj: Record<string, any> = {}
  const source = readFileSync(new URL('./system-bars.ts', import.meta.url), 'utf8')
  runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText,
    {
      exports: exportsObj,
      require: (name: string) => ({
        react: {
          useEffect: (fn: () => void | (() => void)) => {
            const cleanup = fn()
            if (typeof cleanup === 'function') cleanups.push(cleanup)
          },
        },
        'react-native': {
          Platform: { OS: 'android' },
          NativeModules: {
            DsBotSystemBars: {
              setNavigationBarStyle: (lightBar: boolean) => { navCalls.push(lightBar) },
            },
          },
        },
        'expo-system-ui': {
          setBackgroundColorAsync: (color: string) => { bgCalls.push(color) },
        },
        './safe-area-layout.ts': { syncAndroidSystemBars },
      } as Record<string, unknown>)[name] ?? {},
    },
  )

  // Light theme sets lightBar=true (dark icons).
  exportsObj.useAndroidSystemBars(false, '#fcfcfc')
  assert.deepEqual(navCalls, [true])
  assert.deepEqual(bgCalls, ['#fcfcfc'])

  // Opening always-dark PhotoViewer forces lightBar=false (light icons).
  exportsObj.useAndroidDarkNavigationBar(true)
  assert.deepEqual(navCalls, [true, false])

  // Closing PhotoViewer restores lightBar=true (dark icons for light theme).
  cleanups.pop()?.()
  assert.deepEqual(navCalls, [true, false, true])
})
