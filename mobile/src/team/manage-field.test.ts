import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { roomTitle } from '../ui/phrases.ts'
import { optimistic } from './optimistic.ts'
import type { TeamState } from '../connection.ts'

type ElementNode = { type: unknown; props: Record<string, any>; key?: unknown }
type RenderedNode = { type: unknown; props: Record<string, any>; children: unknown[] }

const source = ts.transpileModule(readFileSync(new URL('../screens/manage.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText
const formSource = ts.transpileModule(readFileSync(new URL('../ui/form.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText

const flushMicrotasks = async (turns = 6) => {
  for (let i = 0; i < turns; i++) await new Promise(setImmediate)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

type BeforeRemoveEvent = { preventDefault: () => void; data: { action: unknown } }
type BeforeRemoveListener = (event: BeforeRemoveEvent) => void

function createNavigation() {
  const listeners = new Set<BeforeRemoveListener>()
  const eventListeners = new Map<string, Set<() => void>>()
  const dispatched: unknown[] = []
  let removed = false
  let focused = true
  let navState: { index: number; routes: { key: string }[] } | undefined

  const emitEvent = (name: string) => {
    const set = eventListeners.get(name)
    if (!set) return
    for (const listener of [...set]) listener()
  }

  const emitBeforeRemove = (action: unknown) => {
    let prevented = false
    const event: BeforeRemoveEvent = {
      preventDefault: () => { prevented = true },
      data: { action },
    }
    for (const listener of [...listeners]) listener(event)
    if (!prevented) removed = true
    return { prevented }
  }

  const navigation = {
    navigate: () => {},
    isFocused: () => focused,
    getState: () => navState,
    addListener: (name: string, listener: BeforeRemoveListener | (() => void)) => {
      if (name === 'beforeRemove') {
        listeners.add(listener as BeforeRemoveListener)
        return () => { listeners.delete(listener as BeforeRemoveListener) }
      }
      let set = eventListeners.get(name)
      if (!set) {
        set = new Set()
        eventListeners.set(name, set)
      }
      set.add(listener as () => void)
      return () => { set.delete(listener as () => void) }
    },
    goBack: () => emitBeforeRemove({ type: 'GO_BACK', source: 'back-row' }),
    hardwareBack: () => emitBeforeRemove({ type: 'GO_BACK', source: 'hardware' }),
    popToChat: () => emitBeforeRemove({ type: 'POP_TO', payload: { name: 'Chat' } }),
    dispatch: (action: unknown) => {
      dispatched.push(action)
      return emitBeforeRemove(action)
    },
  }

  return {
    navigation,
    dispatched,
    isRemoved: () => removed,
    resetRemoved: () => { removed = false },
    setFocused: (next: boolean) => {
      if (focused === next) return
      focused = next
      emitEvent(next ? 'focus' : 'blur')
    },
    setRoutes: (keys: string[], index = keys.length - 1) => {
      navState = { index, routes: keys.map(key => ({ key })) }
      emitEvent('state')
    },
  }
}

function createHarness(
  initialTeam: Record<string, unknown>,
  call: (name: string, body: Record<string, unknown>) => Promise<unknown> = async () => ({}),
) {
  let currentTeam: Record<string, unknown> = initialTeam
  type HookSlot = {
    states: unknown[]
    effects: { deps: unknown[] | undefined; cleanup?: () => void }[]
  }
  const slots = new Map<string, HookSlot>()
  let activeSlot: HookSlot | null = null
  let hookCursor = 0
  let effectCursor = 0
  const pendingEffects: (() => void)[] = []

  const getSlot = (key: string): HookSlot => {
    let slot = slots.get(key)
    if (!slot) {
      slot = { states: [], effects: [] }
      slots.set(key, slot)
    }
    return slot
  }

  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return true
    for (let i = 0; i < next.length; i++) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  const preventRemoveCtx = { _ctx: 'PreventRemoveContext' }
  const navRouteCtx = { _ctx: 'NavigationRouteContext' }
  const preventedMap = new Map<string, string>()
  let preventedRoutes: Record<string, { preventRemove: boolean }> = {}
  let preventRemoveNotifyCount = 0
  const setPreventRemove = (id: string, routeKey: string, prevent: boolean) => {
    if (prevent) preventedMap.set(id, routeKey)
    else preventedMap.delete(id)
  }
  const notifyPreventRemove = () => {
    preventRemoveNotifyCount += 1
    const next: Record<string, { preventRemove: boolean }> = {}
    for (const routeKey of preventedMap.values()) next[routeKey] = { preventRemove: true }
    preventedRoutes = next
    // Match @react-navigation/core PreventRemoveProvider emitting a new context object reference.
    preventRemoveValue = { setPreventRemove, notifyPreventRemove, preventedRoutes }
  }
  let preventRemoveValue = { setPreventRemove, notifyPreventRemove, preventedRoutes }

  const alerts: [string, string][] = []
  const jsx = (type: unknown, props: Record<string, any>, key?: unknown) => ({ type, props, key })
  const modules: Record<string, unknown> = {
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    '@react-navigation/native': {
      PreventRemoveContext: preventRemoveCtx,
      NavigationRouteContext: navRouteCtx,
    },
    react: {
      Fragment: 'Fragment',
      isValidElement: (value: unknown) => typeof value === 'object' && value !== null && 'props' in value,
      Children: {
        toArray: (children: unknown): unknown[] => (Array.isArray(children) ? children.flat(Infinity) : children === undefined || children === null ? [] : [children]),
      },
      useCallback: (fn: unknown, deps?: unknown[]) => {
        const slot = activeSlot!
        const index = hookCursor++
        const prev = slot.states[index] as { fn: unknown; deps: unknown[] | undefined } | undefined
        if (!prev || depsChanged(prev.deps, deps)) {
          slot.states[index] = { fn, deps }
        }
        return (slot.states[index] as { fn: unknown }).fn
      },
      useMemo: (fn: () => unknown) => fn(),
      useContext: (ctx: unknown) => {
        if (ctx === preventRemoveCtx) return preventRemoveValue
        if (ctx === navRouteCtx) return undefined
        return {}
      },
      useRef: (initial: unknown) => {
        const slot = activeSlot!
        const index = hookCursor++
        if (!(index in slot.states)) slot.states[index] = { current: initial }
        return slot.states[index]
      },
      useState: (initial: unknown) => {
        const slot = activeSlot!
        const index = hookCursor++
        if (!(index in slot.states)) slot.states[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
        return [
          slot.states[index],
          (value: unknown) => {
            slot.states[index] = typeof value === 'function' ? (value as (prev: unknown) => unknown)(slot.states[index]) : value
          },
        ]
      },
      useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
        const slot = activeSlot!
        const index = effectCursor++
        const prev = slot.effects[index]
        if (!prev || depsChanged(prev.deps, deps)) {
          pendingEffects.push(() => {
            prev?.cleanup?.()
            const cleanup = effect()
            slot.effects[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
          })
        }
      },
    },
    'react-native': {
      ActivityIndicator: 'ActivityIndicator',
      Alert: { alert: (title: string, message: string) => { alerts.push([title, message]) } },
      Image: 'Image',
      KeyboardAvoidingView: 'KeyboardAvoidingView',
      Modal: 'Modal',
      Platform: { OS: 'android' },
      Pressable: 'Pressable',
      ScrollView: 'ScrollView',
      StyleSheet: { create: (styles: unknown) => styles },
      Text: 'Text',
      TextInput: 'TextInput',
      View: 'View',
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    '../nav/sheet.tsx': { confirmDanger: (_confirm: string, _label: string, onConfirm: () => void) => onConfirm(), Sheet: 'Sheet', SheetHeader: 'SheetHeader', useInSheet: () => false },
    '../nav/open-chat.ts': { openChat: (nav: { dispatch: (action: unknown) => void }, target?: unknown) => nav.dispatch({ type: 'POP_TO', payload: { name: 'Chat', params: target } }) },
    '../team/context.tsx': { useTeam: () => ({ team: currentTeam, call }) },
    '../ui/tokens.ts': { useTheme: () => ({ p: {}, dark: false }), type: {}, typedRow: {}, radius: {}, shadow: () => ({}), inkColor: () => '#000' },
    '../ui/avatar/LiveMark.tsx': { MarksShown: { Provider: 'marks-provider' } },
    '../team/mark-state.ts': { botMarkState: () => undefined, isTopBlockInView: () => true },
    '../ui/i18n.ts': { t: (value: string) => value },
    '../ui/phrases.ts': { roomTitle },
    '../ui/icons.tsx': { CheckIcon: 'CheckIcon', ChevronLeftIcon: 'ChevronLeftIcon', ChevronRightIcon: 'ChevronRightIcon', CloseIcon: 'CloseIcon', FolderIcon: 'FolderIcon', GearIcon: 'GearIcon', PauseIcon: 'PauseIcon', PlayIcon: 'PlayIcon', TrashIcon: 'TrashIcon' },
    '../ui/marks.tsx': { Avatar: 'Avatar', COLOR_PAINT: {}, RoomAvatar: 'RoomAvatar' },
    '../ui/press.tsx': { Press: 'Pressable', IconButton: 'Pressable' },
    '../ui/top-bar.tsx': {
      TopBar: ({ title, onBack }: { title?: string; onBack?: () => void }) =>
        jsx('View', { children: [onBack ? jsx('Pressable', { accessibilityLabel: 'Back', onPress: onBack }) : null, title ? jsx('Text', { children: title }) : null] }),
    },
    '../ui/bottom-sheet.tsx': { BottomSheet: 'BottomSheet', OptionSheet: 'OptionSheet' },
    '../../../ds-bot/src/shared/characters.js': { lookOf: () => ({ shape: 'star', color: 'blue' }), PICKER_SHAPES: ['star'], SHAPES: {} },
    '../../../ds-bot/src/shared/browser-endpoints.js': { canCallEndpoint: () => true },
    '../team/capabilities.ts': { capabilityStatusText: () => '' },
    './model-menu.tsx': { ModelMenu: 'ModelMenu', ModelPicker: 'ModelPicker' },
    '../team/model-picker.ts': { isLocalRoute: () => false },
  }

  const animated = {
    default: { View: 'View' },
    __esModule: true,
    useSharedValue: (value: unknown) => ({ value }),
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => true,
    withSpring: (value: unknown) => value,
  }
  const form: Record<string, unknown> = {}
  const formModules: Record<string, unknown> = {
    ...modules,
    'react-native-reanimated': animated,
    './press.tsx': modules['../ui/press.tsx'],
    './icons.tsx': modules['../ui/icons.tsx'],
    './bottom-sheet.tsx': modules['../ui/bottom-sheet.tsx'],
    './tokens.ts': modules['../ui/tokens.ts'],
    '../nav/in-sheet.ts': { useInSheet: () => false },
  }
  runInNewContext(formSource, { exports: form, require: (name: string) => formModules[name] ?? {} })
  modules['../ui/form.tsx'] = form

  const exports: Record<string, any> = {}
  runInNewContext(source, { exports, require: (name: string) => modules[name] ?? {} })

  let visitedSlots: Set<string> | null = null
  const expand = (node: unknown, path: string): unknown => {
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}.${i}`))
    if (!node || typeof node !== 'object' || !('type' in node)) return node
    const element = node as ElementNode
    const nodePath = element.key !== undefined && element.key !== null ? `${path}[${String(element.key)}]` : path
    if (typeof element.type === 'function') {
      const prevSlot = activeSlot
      const prevHook = hookCursor
      const prevEffect = effectCursor
      const slotKey = `${nodePath}:${element.type.name || 'anon'}`
      visitedSlots?.add(slotKey)
      activeSlot = getSlot(slotKey)
      hookCursor = 0
      effectCursor = 0
      let rendered: unknown
      try {
        rendered = (element.type as (props: unknown) => unknown)(element.props)
      } finally {
        activeSlot = prevSlot
        hookCursor = prevHook
        effectCursor = prevEffect
      }
      return expand(rendered, `${nodePath}>`)
    }
    const rawChildren = element.props?.children
    const childList = Array.isArray(rawChildren) ? rawChildren : rawChildren === undefined ? [] : [rawChildren]
    return {
      type: element.type,
      props: element.props,
      children: childList.map((child, i) => expand(child, `${nodePath}.${i}`)),
    } satisfies RenderedNode
  }

  const render = (name: string, props: unknown): RenderedNode => {
    visitedSlots = new Set()
    const tree = expand({ type: exports[name], props }, name) as RenderedNode
    const visited = visitedSlots
    visitedSlots = null
    for (const [key, slot] of [...slots.entries()]) {
      if (!visited.has(key)) {
        for (const eff of slot.effects) eff?.cleanup?.()
        slots.delete(key)
      }
    }
    for (const effect of pendingEffects.splice(0)) effect()
    return tree
  }

  const unmount = () => {
    for (const slot of slots.values()) {
      for (const eff of slot.effects) eff?.cleanup?.()
    }
    slots.clear()
  }

  return {
    render,
    unmount,
    alerts,
    getTeam: () => currentTeam,
    setTeam: (next: Record<string, unknown>) => { currentTeam = next },
    isRemovePrevented: (routeKey: string) => preventedRoutes[routeKey]?.preventRemove === true,
    preventRemoveNotifyCount: () => preventRemoveNotifyCount,
  }
}

function collectNodes(node: unknown): RenderedNode[] {
  if (Array.isArray(node)) return node.flatMap(collectNodes)
  if (!node || typeof node !== 'object' || !('type' in node)) return []
  const rendered = node as RenderedNode
  return [rendered, ...collectNodes(rendered.children)]
}

function findInputByPlaceholder(tree: RenderedNode, placeholder: string): RenderedNode {
  const input = collectNodes(tree).find(n => n.type === 'TextInput' && n.props.placeholder === placeholder)
  assert.ok(input, `expected TextInput with placeholder "${placeholder}"`)
  return input
}

function findBackButton(tree: RenderedNode): RenderedNode {
  const btn = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityLabel === 'Back')
  assert.ok(btn, 'expected BackRow Pressable')
  return btn
}

function textContents(tree: RenderedNode): string[] {
  return collectNodes(tree)
    .filter(n => n.type === 'Text')
    .flatMap(n => n.children)
    .filter((c): c is string => typeof c === 'string')
}

const botTeam = (botOverrides: Record<string, unknown> = {}) => ({
  bots: [{ id: 'b1', name: 'Chief', role: 'Research lead', instructions: 'Coordinate tasks', ...botOverrides }],
  rooms: [],
})

const groupTeam = (roomOverrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  bots: [{ id: 'b1', name: 'Chief' }],
  rooms: [{ id: 'r1', name: 'Launch', named: true, notice: 'Share daily updates', members: ['b1'], admin: 'b1', ...roomOverrides }],
  ...extra,
})

test('untouched focus and blur on populated Bot and Group fields sends no write', async () => {
  const botWrites: unknown[] = []
  const botNav = createNavigation()
  const botHarness = createHarness(botTeam(), async (name, body) => { botWrites.push([name, body]); return {} })
  const botTree = botHarness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: botNav.navigation })

  findInputByPlaceholder(botTree, 'Bob').props.onBlur()
  findInputByPlaceholder(botTree, 'Research, admin…').props.onBlur()
  findInputByPlaceholder(botTree, 'What this Bot is for…').props.onBlur()
  await flushMicrotasks()
  assert.deepEqual(botWrites, [])
  botHarness.unmount()

  const groupWrites: unknown[] = []
  const groupNav = createNavigation()
  const groupHarness = createHarness(groupTeam(), async (name, body) => { groupWrites.push([name, body]); return {} })
  const groupTree = groupHarness.render('GroupSettings', { route: { params: { roomId: 'r1' } }, navigation: groupNav.navigation })

  findInputByPlaceholder(groupTree, 'Name after members').props.onBlur()
  findInputByPlaceholder(groupTree, 'Shared instructions every member reads before speaking…').props.onBlur()
  await flushMicrotasks()
  assert.deepEqual(groupWrites, [])
  groupHarness.unmount()
})

test('explicit clearing saves empty strings for optional fields and reverts Bot Name without writing', async () => {
  const botWrites: unknown[] = []
  const botNav = createNavigation()
  const botHarness = createHarness(botTeam(), async (name, body) => { botWrites.push([name, body]); return {} })
  const botProps = { route: { params: { botId: 'b1' } }, navigation: botNav.navigation }
  let botTree = botHarness.render('BotEdit', botProps)

  // Clearing Bot Name skips save({ name }) and reverts draft back to bot.name.
  findInputByPlaceholder(botTree, 'Bob').props.onChangeText('')
  botTree = botHarness.render('BotEdit', botProps)
  assert.equal(findInputByPlaceholder(botTree, 'Bob').props.value, '')
  findInputByPlaceholder(botTree, 'Bob').props.onBlur()
  await flushMicrotasks()
  botTree = botHarness.render('BotEdit', botProps)
  assert.equal(findInputByPlaceholder(botTree, 'Bob').props.value, 'Chief')
  assert.deepEqual(botWrites, [])

  // Clearing Bot Label and Bot Instructions explicitly saves ''.
  findInputByPlaceholder(botTree, 'Research, admin…').props.onChangeText('')
  findInputByPlaceholder(botTree, 'Research, admin…').props.onBlur()
  findInputByPlaceholder(botTree, 'What this Bot is for…').props.onChangeText('   ')
  findInputByPlaceholder(botTree, 'What this Bot is for…').props.onBlur()
  await flushMicrotasks()
  assert.deepEqual(JSON.parse(JSON.stringify(botWrites)), [
    ['update-bot', { id: 'b1', role: '' }],
    ['update-bot', { id: 'b1', instructions: '' }],
  ])
  botHarness.unmount()

  // Clearing Group Name and Group Notice explicitly saves ''.
  const groupWrites: unknown[] = []
  const groupNav = createNavigation()
  const groupHarness = createHarness(groupTeam(), async (name, body) => { groupWrites.push([name, body]); return {} })
  const groupProps = { route: { params: { roomId: 'r1' } }, navigation: groupNav.navigation }
  const groupTree = groupHarness.render('GroupSettings', groupProps)

  findInputByPlaceholder(groupTree, 'Name after members').props.onChangeText('')
  findInputByPlaceholder(groupTree, 'Name after members').props.onBlur()
  findInputByPlaceholder(groupTree, 'Shared instructions every member reads before speaking…').props.onChangeText('')
  findInputByPlaceholder(groupTree, 'Shared instructions every member reads before speaking…').props.onBlur()
  await flushMicrotasks()
  assert.deepEqual(JSON.parse(JSON.stringify(groupWrites)), [
    ['update-room', { id: 'r1', name: '' }],
    ['update-room', { id: 'r1', notice: '' }],
  ])
  groupHarness.unmount()
})

test('failed saves and canceled unlocks retain the typed draft', async () => {
  for (const mode of ['error', 'unlock-canceled'] as const) {
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async () => {
      if (mode === 'unlock-canceled') {
        const err = new Error('Canceled') as Error & { code?: string }
        err.code = 'unlock/canceled'
        throw err
      }
      throw new Error('Host offline')
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Systems architect')
    findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
    await flushMicrotasks()

    tree = harness.render('BotEdit', props)
    assert.equal(findInputByPlaceholder(tree, 'Research, admin…').props.value, 'Systems architect', `${mode} retains draft`)
    if (mode === 'error') {
      assert.ok(textContents(tree).includes('Host offline'), 'error message is shown')
    }
    harness.unmount()
  }
})

test('concurrent typing during an in-flight save preserves the newer draft', async () => {
  const saveGate = deferred<unknown>()
  const writes: unknown[] = []
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (name, body) => {
    writes.push([name, body])
    return saveGate.promise
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  const label = findInputByPlaceholder(tree, 'Research, admin…')
  label.props.onChangeText('First edit')
  label.props.onBlur()
  await flushMicrotasks()
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['update-bot', { id: 'b1', role: 'First edit' }]])

  // User continues typing while the first save is still pending.
  tree = harness.render('BotEdit', props)
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Second edit')

  // First save resolves; newer draft must NOT be cleared.
  saveGate.resolve({})
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.equal(findInputByPlaceholder(tree, 'Research, admin…').props.value, 'Second edit')
  harness.unmount()
})

test('BackRow and hardware back flush dirty fields before leaving BotEdit and GroupSettings', async () => {
  for (const trigger of ['back-row', 'hardware'] as const) {
    // BotEdit
    const botWrites: unknown[] = []
    const botGate = deferred<unknown>()
    const botNav = createNavigation()
    const botHarness = createHarness(botTeam(), async (name, body) => {
      botWrites.push([name, body])
      return botGate.promise
    })
    const botProps = { route: { params: { botId: 'b1' } }, navigation: botNav.navigation }
    const botTree = botHarness.render('BotEdit', botProps)

    findInputByPlaceholder(botTree, 'Research, admin…').props.onChangeText('Ops lead')
    if (trigger === 'back-row') findBackButton(botTree).props.onPress()
    else botNav.navigation.hardwareBack()

    assert.equal(botNav.isRemoved(), false, `BotEdit ${trigger}: prevented until flush completes`)
    assert.deepEqual(JSON.parse(JSON.stringify(botWrites)), [['update-bot', { id: 'b1', role: 'Ops lead' }]])

    botGate.resolve({})
    await flushMicrotasks()
    assert.equal(botNav.isRemoved(), true, `BotEdit ${trigger}: leaves after flush succeeds`)
    assert.equal(botNav.dispatched.length, 1)
    botHarness.unmount()

    // GroupSettings
    const groupWrites: unknown[] = []
    const groupGate = deferred<unknown>()
    const groupNav = createNavigation()
    const groupHarness = createHarness(groupTeam(), async (name, body) => {
      groupWrites.push([name, body])
      return groupGate.promise
    })
    const groupProps = { route: { params: { roomId: 'r1' } }, navigation: groupNav.navigation }
    const groupTree = groupHarness.render('GroupSettings', groupProps)

    findInputByPlaceholder(groupTree, 'Shared instructions every member reads before speaking…').props.onChangeText('New notice')
    if (trigger === 'back-row') findBackButton(groupTree).props.onPress()
    else groupNav.navigation.hardwareBack()

    assert.equal(groupNav.isRemoved(), false, `GroupSettings ${trigger}: prevented until flush completes`)
    assert.deepEqual(JSON.parse(JSON.stringify(groupWrites)), [['update-room', { id: 'r1', notice: 'New notice' }]])

    groupGate.resolve({})
    await flushMicrotasks()
    assert.equal(groupNav.isRemoved(), true, `GroupSettings ${trigger}: leaves after flush succeeds`)
    assert.equal(groupNav.dispatched.length, 1)
    groupHarness.unmount()
  }
})

test('failed beforeRemove flush keeps user on screen and allows a second back for the unchanged draft', async () => {
  let shouldFail = true
  const writes: unknown[] = []
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (name, body) => {
    writes.push([name, body])
    if (shouldFail) throw new Error('Network unreachable')
    return {}
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Offline edit')
  findBackButton(tree).props.onPress()
  await flushMicrotasks()

  tree = harness.render('BotEdit', props)
  assert.equal(nav.isRemoved(), false, 'first back stays on screen after failure')
  assert.equal(findInputByPlaceholder(tree, 'Research, admin…').props.value, 'Offline edit')
  assert.ok(textContents(tree).includes('Network unreachable'))

  // Editing the failed draft retries saving on the next back instead of leaving immediately.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Offline edit 2')
  findBackButton(tree).props.onPress()
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), false, 'edited failed draft retries save and stays when still failing')
  assert.equal(writes.length, 2)

  // Pressing back a second time without changing the failed draft leaves without trapping the user.
  nav.navigation.hardwareBack()
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), true, 'second back for unchanged failed draft leaves cleanly')
  assert.equal(writes.length, 2, 'second back does not retry failed write')
  harness.unmount()
})

test('blur and beforeRemove firing together reuse the in-flight save without duplicating writes', async () => {
  const saveGate = deferred<unknown>()
  const writes: unknown[] = []
  const nav = createNavigation()
  const harness = createHarness(groupTeam(), async (name, body) => {
    writes.push([name, body])
    return saveGate.promise
  })
  const props = { route: { params: { roomId: 'r1' } }, navigation: nav.navigation }
  const tree = harness.render('GroupSettings', props)

  const nameInput = findInputByPlaceholder(tree, 'Name after members')
  nameInput.props.onChangeText('Alpha')
  // Blur starts the save, and BackRow fires beforeRemove immediately after.
  nameInput.props.onBlur()
  findBackButton(tree).props.onPress()

  assert.equal(nav.isRemoved(), false)
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['update-room', { id: 'r1', name: 'Alpha' }]])

  saveGate.resolve({})
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), true)
  assert.equal(writes.length, 1, 'no duplicate write when blur and beforeRemove overlap')
  harness.unmount()
})

test('GroupSettings read-only host disables Field saves without writing and pins ErrorNote outside ScrollView', async () => {
  const writes: unknown[] = []
  const team: Record<string, unknown> = groupTeam()
  const nav = createNavigation()
  const harness = createHarness(team, async (name, body) => {
    writes.push([name, body])
    throw new Error('Host offline')
  })
  const props = { route: { params: { roomId: 'r1' } }, navigation: nav.navigation }
  let tree = harness.render('GroupSettings', props)

  // A failed write pins the error banner outside ScrollView so it remains visible regardless of scroll offset.
  findInputByPlaceholder(tree, 'Name after members').props.onChangeText('New Name')
  findBackButton(tree).props.onPress()
  await flushMicrotasks()
  tree = harness.render('GroupSettings', props)
  assert.equal(writes.length, 1)
  assert.equal(nav.isRemoved(), false)
  assert.ok(textContents(tree).includes('Host offline'), 'failure reason is shown to the user')
  const scrollView = collectNodes(tree).find(n => n.type === 'ScrollView')
  assert.ok(scrollView)
  assert.equal(textContents(scrollView).includes('Host offline'), false, 'error is pinned outside ScrollView')

  // When the host turns read-only, the disabled Field writes nothing on back and lets the user leave.
  writes.length = 0
  team.readOnly = 'Locked by another process (pid 42)'
  tree = harness.render('GroupSettings', props)
  findBackButton(tree).props.onPress()
  await flushMicrotasks()
  assert.deepEqual(writes, [])
  assert.equal(nav.isRemoved(), true)
  harness.unmount()
})

test('Delete Bot, Duplicate Bot, and Delete group bypass dirty-field flush on programmatic openChat', async () => {
  // 1. Delete Bot with a dirty draft leaves immediately without flushing update-bot.
  {
    const writes: unknown[] = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async (name, body) => {
      writes.push([name, body])
      if (name === 'delete-bot') return {}
      throw new Error('Unexpected write')
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    const tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('TakenName')
    const deleteBtn = collectNodes(tree).find(n => n.type === 'Pressable' && textContents(n).includes('Delete Bot'))
    assert.ok(deleteBtn)
    deleteBtn.props.onPress()
    await flushMicrotasks()

    assert.equal(nav.isRemoved(), true, 'Delete Bot leaves via openChat without interception')
    assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['delete-bot', { id: 'b1' }]])
    harness.unmount()
  }

  // 2a. Duplicate Bot with a previously refused draft leaves via useOpenWhenListed without retrying update-bot on unmount.
  {
    const writes: unknown[] = []
    const nav = createNavigation()
    const initial = botTeam()
    const harness = createHarness(initial, async (name, body) => {
      writes.push([name, body])
      if (name === 'duplicate-bot') return { id: 'b2', name: 'Chief 2' }
      if (name === 'update-bot' && body.name === 'TakenName') throw new Error('Name TakenName is not available')
      throw new Error('Unexpected write')
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    const tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('TakenName')
    findInputByPlaceholder(tree, 'Bob').props.onBlur()
    await flushMicrotasks()

    const dupBtn = collectNodes(tree).find(n => n.type === 'Pressable' && textContents(n).includes('Duplicate'))
    assert.ok(dupBtn)
    dupBtn.props.onPress()
    await flushMicrotasks()

    // Team state updates to list the duplicated bot -> useOpenWhenListed calls openChat.
    harness.setTeam({ ...initial, bots: [...(initial.bots as any[]), { id: 'b2', name: 'Chief 2' }] })
    harness.render('BotEdit', props)
    await flushMicrotasks()

    assert.equal(nav.isRemoved(), true, 'Duplicate Bot leaves via useOpenWhenListed without interception')
    harness.unmount()
    await flushMicrotasks()
    assert.deepEqual(JSON.parse(JSON.stringify(writes)), [
      ['update-bot', { id: 'b1', name: 'TakenName' }],
      ['duplicate-bot', { id: 'b1' }],
    ])
  }

  // 2b. Duplicate Bot with an unblurred unsaved edit leaves via useOpenWhenListed and persists the edit on unmount.
  {
    const writes: unknown[] = []
    const nav = createNavigation()
    const initial = botTeam()
    const harness = createHarness(initial, async (name, body) => {
      writes.push([name, body])
      if (name === 'duplicate-bot') return { id: 'b2', name: 'Chief 2' }
      if (name === 'update-bot') return {}
      throw new Error('Unexpected write')
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    const tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Updated role')
    const dupBtn = collectNodes(tree).find(n => n.type === 'Pressable' && textContents(n).includes('Duplicate'))
    assert.ok(dupBtn)
    dupBtn.props.onPress()
    await flushMicrotasks()

    harness.setTeam({ ...initial, bots: [...(initial.bots as any[]), { id: 'b2', name: 'Chief 2' }] })
    harness.render('BotEdit', props)
    await flushMicrotasks()

    assert.equal(nav.isRemoved(), true, 'Duplicate Bot leaves via useOpenWhenListed without interception')
    harness.unmount()
    await flushMicrotasks()
    assert.deepEqual(JSON.parse(JSON.stringify(writes)), [
      ['duplicate-bot', { id: 'b1' }],
      ['update-bot', { id: 'b1', role: 'Updated role' }],
    ], 'unblurred edit on original Bot is persisted on unmount instead of discarded')
  }

  // 3. Delete group with a dirty draft leaves immediately without flushing update-room.
  {
    const writes: unknown[] = []
    const nav = createNavigation()
    const harness = createHarness(groupTeam(), async (name, body) => {
      writes.push([name, body])
      if (name === 'delete-room') return {}
      throw new Error('Unexpected write')
    })
    const props = { route: { params: { roomId: 'r1' } }, navigation: nav.navigation }
    const tree = harness.render('GroupSettings', props)

    findInputByPlaceholder(tree, 'Name after members').props.onChangeText('Unsaved Group')
    const deleteBtn = collectNodes(tree).find(n => n.type === 'Pressable' && textContents(n).includes('Delete group'))
    assert.ok(deleteBtn)
    deleteBtn.props.onPress()
    await flushMicrotasks()

    assert.equal(nav.isRemoved(), true, 'Delete group leaves via openChat without interception')
    assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['delete-room', { id: 'r1' }]])
    harness.unmount()
  }
})

test('user-initiated POP_TO (notification banner / deep link) flushes dirty drafts before leaving', async () => {
  const saveGate = deferred<unknown>()
  const writes: unknown[] = []
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (name, body) => {
    writes.push([name, body])
    return saveGate.promise
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  const tree = harness.render('BotEdit', props)

  findInputByPlaceholder(tree, 'What this Bot is for…').props.onChangeText('Check PRs daily')
  nav.navigation.popToChat()

  assert.equal(nav.isRemoved(), false, 'POP_TO waits for dirty draft flush')
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [['update-bot', { id: 'b1', instructions: 'Check PRs daily' }]])

  saveGate.resolve({})
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), true, 'POP_TO completes after flush succeeds')
  assert.equal(nav.dispatched.length, 1)
  harness.unmount()
})

test('second back while flush is in flight keeps user on screen with ErrorNote on failure until next back', async () => {
  const saveGate = deferred<unknown>()
  const writes: unknown[] = []
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (name, body) => {
    writes.push([name, body])
    return saveGate.promise
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Slow edit')
  // First back starts the flush.
  findBackButton(tree).props.onPress()
  assert.equal(nav.isRemoved(), false)
  assert.equal(writes.length, 1)

  // Second back arrives while the flush is still in flight.
  nav.navigation.hardwareBack()
  assert.equal(nav.isRemoved(), false)

  // Flush fails: must stay on screen with ErrorNote visible and draft intact instead of silently discarding.
  saveGate.reject(new Error('Request timed out'))
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.equal(nav.isRemoved(), false, 'does not auto-leave and swallow error on in-flight double-back')
  assert.equal(nav.dispatched.length, 0)
  assert.ok(textContents(tree).includes('Request timed out'), 'shows inline ErrorNote on failure')
  assert.equal(findInputByPlaceholder(tree, 'Research, admin…').props.value, 'Slow edit', 'retains draft')

  // Subsequent back after seeing the error leaves directly without retrying.
  const nextBack = nav.navigation.goBack()
  assert.equal(nextBack.prevented, false)
  assert.equal(nav.isRemoved(), true)
  assert.equal(writes.length, 1)
  harness.unmount()
})

test('stale GO_BACK is not dispatched onto a modal pushed while flush was in flight', async () => {
  const saveGate = deferred<unknown>()
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async () => saveGate.promise)
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  const tree = harness.render('BotEdit', props)

  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Saved while away')
  findBackButton(tree).props.onPress()
  assert.equal(nav.isRemoved(), false)

  // User opens Settings modal on top of BotEdit before the flush settles.
  nav.setFocused(false)
  saveGate.resolve({})
  await flushMicrotasks()

  assert.equal(nav.dispatched.length, 0, 'does not replay stale GO_BACK while unfocused')
  assert.equal(nav.isRemoved(), false)
  harness.unmount()
})

test('optimistic write rollback with trimmed whitespace edit retains the draft', async () => {
  const saveGate = deferred<unknown>()
  const writes: unknown[] = []
  const initial = botTeam()
  const nav = createNavigation()
  let harness!: ReturnType<typeof createHarness>
  harness = createHarness(initial, async (name, body) => {
    writes.push([name, body])
    const prev = harness.getTeam()
    const next = optimistic(prev as unknown as TeamState, name, body)
    if (next) harness.setTeam(next as unknown as Record<string, unknown>)
    try {
      return await saveGate.promise
    } catch (err) {
      harness.setTeam(prev)
      throw err
    }
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // Type with trailing space and blur: optimistic update immediately sets bot.role = 'Ops'.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops ')
  findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
  tree = harness.render('BotEdit', props)
  assert.equal(((harness.getTeam().bots as any[])[0]).role, 'Ops', 'optimistic team updated')

  // Remove trailing space and blur again while first save is still in flight.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
  findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
  assert.equal(writes.length, 1, 'reuses in-flight save for same trimmed value')

  // First save fails and rolls back bot.role to 'Research lead'; draft 'Ops' must survive.
  saveGate.reject(new Error('Host rejected'))
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.equal(((harness.getTeam().bots as any[])[0]).role, 'Research lead', 'team rolled back')
  assert.equal(findInputByPlaceholder(tree, 'Research, admin…').props.value, 'Ops', 'draft retained after rollback')
  harness.unmount()
})

test('What it takes care of stays mounted during optimistic save and retains draft on rollback', async () => {
  const saveGate = deferred<unknown>()
  const initial = botTeam({ duty: { on: true, text: 'Old task' } })
  const nav = createNavigation()
  let harness!: ReturnType<typeof createHarness>
  harness = createHarness(initial, async (name, body) => {
    const prev = harness.getTeam()
    const next = optimistic(prev as unknown as TeamState, name, body)
    if (next) harness.setTeam(next as unknown as Record<string, unknown>)
    try {
      return await saveGate.promise
    } catch (err) {
      harness.setTeam(prev)
      throw err
    }
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  const dutyPlaceholder = 'What should it take care of? Leave this empty and it asks you.'
  let tree = harness.render('BotEdit', props)

  findInputByPlaceholder(tree, dutyPlaceholder).props.onChangeText('Check CI daily')
  findInputByPlaceholder(tree, dutyPlaceholder).props.onBlur()
  tree = harness.render('BotEdit', props)
  // Optimistic merge keeps duty.on === true so the field stays mounted.
  assert.equal(findInputByPlaceholder(tree, dutyPlaceholder).props.value, 'Check CI daily')

  // Write fails and rolls back to 'Old task'; draft stays intact.
  saveGate.reject(new Error('Network unreachable'))
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.equal(findInputByPlaceholder(tree, dutyPlaceholder).props.value, 'Check CI daily')
  harness.unmount()
})

test('multi-field beforeRemove flush keeps error visible when first field fails and second succeeds', async () => {
  const nameGate = deferred<unknown>()
  const roleGate = deferred<unknown>()
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (_name, body) => {
    if ('name' in body) return nameGate.promise
    return roleGate.promise
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
  findBackButton(tree).props.onPress()

  // First write fails, then second write succeeds shortly after.
  nameGate.reject(new Error('Name Taken is not available'))
  await flushMicrotasks()
  roleGate.resolve({})
  await flushMicrotasks()

  tree = harness.render('BotEdit', props)
  assert.equal(nav.isRemoved(), false, 'stays on screen when one field failed')
  assert.ok(textContents(tree).includes('Name Taken is not available'), 'error is not wiped by sibling success')
  const scrollView = collectNodes(tree).find(n => n.type === 'ScrollView')
  assert.ok(scrollView)
  assert.equal(textContents(scrollView).includes('Name Taken is not available'), false, 'error is pinned outside ScrollView')
  harness.unmount()
})

test('subsequent write to another field or switch does not clear error while a failed field retains its draft', async () => {
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (_name, body) => {
    if (body.name === 'Taken') throw new Error('Name Taken is not available')
    return {}
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // First field fails on blur -> error shown, draft retained.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Name Taken is not available'))

  // A subsequent write on another field succeeds -> error must remain visible.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
  findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Name Taken is not available'), 'sibling field write does not clear failed field error')

  // Toggling Private switch succeeds -> error must still remain visible.
  const privateSwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && n.props.accessibilityLabel === 'Private')
  assert.ok(privateSwitch)
  privateSwitch.props.onPress()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Name Taken is not available'), 'switch write does not clear failed field error')

  // Fixing the failed field and saving clears the error.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('ValidName')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.equal(textContents(tree).includes('Name Taken is not available'), false, 'error clears once failed field succeeds')
  harness.unmount()
})

test('stale POP_TO is not dispatched onto a screen pushed while flush was in flight', async () => {
  // 1. Focused screen receives POP_TO, then loses focus (e.g. Settings pushed) before flush settles.
  {
    const saveGate = deferred<unknown>()
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async () => saveGate.promise)
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    const tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
    nav.navigation.popToChat()
    assert.equal(nav.isRemoved(), false)

    // User pushes Settings modal before the flush settles.
    nav.setFocused(false)
    saveGate.resolve({})
    await flushMicrotasks()

    assert.equal(nav.dispatched.length, 0, 'does not replay stale POP_TO while unfocused after losing focus')
    assert.equal(nav.isRemoved(), false)
    harness.unmount()
  }

  // 2. Screen was already unfocused when POP_TO arrived (e.g. notification tapped from Settings on top).
  {
    const saveGate = deferred<unknown>()
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async () => saveGate.promise)
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    const tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
    nav.setFocused(false)
    nav.navigation.popToChat()
    assert.equal(nav.isRemoved(), false)

    saveGate.resolve({})
    await flushMicrotasks()

    assert.equal(nav.dispatched.length, 1, 'completes POP_TO that originated while unfocused')
    assert.equal(nav.isRemoved(), true)
    harness.unmount()
  }
})

test('overlapping older failed write does not permanently lock error state after newer write succeeds', async () => {
  const firstGate = deferred<unknown>()
  const secondGate = deferred<unknown>()
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (_name, body) => {
    if (body.name === 'Taken') return firstGate.promise
    if (body.name === 'ValidName') return secondGate.promise
    return {}
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // First commit ('Taken') starts and is still in flight.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()

  // User edits to 'ValidName' and blurs before 'Taken' settles.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('ValidName')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()

  // Older write fails, then newer write succeeds and clears the draft.
  firstGate.reject(new Error('Name Taken is not available'))
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.equal(textContents(tree).includes('Name Taken is not available'), true, 'shows error while older write failed and newer write is still in flight')

  secondGate.resolve({})
  await flushMicrotasks()

  // The newer succeeding write to the same field must immediately clear the stale ErrorNote banner.
  tree = harness.render('BotEdit', props)
  assert.equal(textContents(tree).includes('Name Taken is not available'), false, 'newer write to same field clears stale error immediately without unrelated write')
  harness.unmount()
})

test('new edit typed while beforeRemove flush succeeds is still flushed on next back', async () => {
  const firstGate = deferred<unknown>()
  const secondGate = deferred<unknown>()
  const writes: Record<string, unknown>[] = []
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (_name, body) => {
    writes.push(body)
    if (body.role === 'First') return firstGate.promise
    if (body.role === 'Second') return secondGate.promise
    return {}
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  const tree = harness.render('BotEdit', props)

  // First edit triggers flush on back.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('First')
  const firstBack = nav.navigation.goBack()
  assert.equal(firstBack.prevented, true)
  assert.equal(writes.length, 1)

  // User continues typing while the first flush is still in flight.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Second')

  // First flush succeeds, but 'Second' is still dirty so the screen stays open.
  firstGate.resolve({})
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), false, 'stays on screen while newer draft is unsaved')

  // Next back must flush 'Second' rather than treating it as a failed draft snapshot.
  const secondBack = nav.navigation.goBack()
  assert.equal(secondBack.prevented, true, 'intercepts back to flush newly edited draft')
  assert.equal(nav.isRemoved(), false)
  assert.equal(writes.length, 2)
  assert.equal(writes[1].role, 'Second')

  secondGate.resolve({})
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), true, 'leaves once newer draft finishes saving')
  harness.unmount()
})

test('new edit in another field during a failed beforeRemove flush is still flushed on next back', async () => {
  const firstNameGate = deferred<unknown>()
  const writes: Record<string, unknown>[] = []
  let nameAttempts = 0
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (_name, body) => {
    writes.push(body)
    if (body.name === 'Taken') {
      nameAttempts += 1
      if (nameAttempts === 1) return firstNameGate.promise
      throw new Error('Name Taken is not available')
    }
    return {}
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  const tree = harness.render('BotEdit', props)

  // Name edit starts flushing on back.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  const firstBack = nav.navigation.goBack()
  assert.equal(firstBack.prevented, true)

  // While Name flush is in flight, user edits Label (never attempted yet).
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')

  firstNameGate.reject(new Error('Name Taken is not available'))
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), false)

  // Second back must still intercept and flush Label ('Ops') without retrying the already-failed Name.
  const secondBack = nav.navigation.goBack()
  assert.equal(secondBack.prevented, true)
  await flushMicrotasks()
  assert.equal(writes.some(w => w.role === 'Ops'), true, 'unattempted Label draft is flushed on second back')
  assert.equal(nameAttempts, 1, 'already-failed Name draft is not retried when flushing Label')
  assert.equal(nav.isRemoved(), true, 'leaves cleanly once the new Label edit saves and only already-failed Name remains')
  harness.unmount()
})

test('Field.hasFailed() clears when remote saved value converges to refused draft', async () => {
  const nav = createNavigation()
  const initial = botTeam()
  const harness = createHarness(initial, async (_name, body) => {
    if (body.name === 'Bob') throw new Error('Transient error')
    return {}
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // Edit Name to 'Bob' and blur -> fails, error shown, refused.current = 'Bob'.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Bob')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Transient error'))

  // Remote team state refreshes and converges to name: 'Bob'.
  harness.setTeam(botTeam({ name: 'Bob' }))
  tree = harness.render('BotEdit', props)

  // Editing another field and saving cleanly must clear the stale ErrorNote banner.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
  findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.equal(textContents(tree).includes('Transient error'), false, 'error banner clears once remote value matches refused draft')
  harness.unmount()
})

test('stale failedRef from earlier back flush does not skip flush after a subsequent blur save', async () => {
  const writes: Record<string, unknown>[] = []
  let failTaken = true
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (_name, body) => {
    writes.push(body)
    if (body.name === 'Taken' && failTaken) throw new Error('Name Taken is not available')
    return {}
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // 1. Type 'Taken' and press back -> flush fails, failedRef records Name -> 'Taken'.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  const firstBack = nav.navigation.goBack()
  assert.equal(firstBack.prevented, true)
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), false)

  // 2. Fix Name to 'Bob' and blur -> saves cleanly (clears refused.current and draft, does not touch failedRef).
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Bob')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  await flushMicrotasks()
  harness.setTeam(botTeam({ name: 'Bob' }))
  tree = harness.render('BotEdit', props)

  // 3. Re-enter 'Taken' without blurring (now available) and press back -> must flush, not escape via stale failedRef.
  failTaken = false
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  const secondBack = nav.navigation.goBack()
  assert.equal(secondBack.prevented, true, 'intercepts back to flush re-entered draft instead of hitting stale failedRef')
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), true, 'leaves after re-entered draft saves cleanly')
  assert.equal(writes.filter(w => w.name === 'Taken').length, 2, 're-entered draft was flushed on second back')
  harness.unmount()
})

test('useFieldFlush syncs PreventRemoveContext for iOS native-stack swipe-back', async () => {
  const saveGate = deferred<unknown>()
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async () => saveGate.promise)
  const routeKey = 'BotEdit-key-1'
  const props = { route: { key: routeKey, params: { botId: 'b1' } }, navigation: nav.navigation }
  const tree = harness.render('BotEdit', props)

  assert.equal(harness.isRemovePrevented(routeKey), false, 'clean screen allows native swipe-back')

  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  assert.equal(harness.isRemovePrevented(routeKey), true, 'dirty field enables preventNativeDismiss')

  const firstBack = nav.navigation.goBack()
  assert.equal(firstBack.prevented, true)
  assert.equal(harness.isRemovePrevented(routeKey), true, 'remains prevented while flush is in flight')

  saveGate.reject(new Error('Name Taken is not available'))
  await flushMicrotasks()
  assert.equal(harness.isRemovePrevented(routeKey), false, 'releases preventNativeDismiss once all dirty fields have failed so swipe-back can leave')

  // Editing to a new value re-arms preventNativeDismiss.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken2')
  assert.equal(harness.isRemovePrevented(routeKey), true, 'new draft re-enables preventNativeDismiss')

  harness.unmount()
  assert.equal(harness.isRemovePrevented(routeKey), false, 'unmount clears preventNativeDismiss')
})

test('in-flight second back keeps error and failed draft visible when one sibling succeeds and another fails', async () => {
  const nameGate = deferred<unknown>()
  const roleGate = deferred<unknown>()
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (_name, body) => {
    if ('name' in body) return nameGate.promise
    if ('role' in body) return roleGate.promise
    return {}
  })
  const props = { route: { key: 'BotEdit-multi', params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')

  const firstBack = nav.navigation.goBack()
  assert.equal(firstBack.prevented, true)

  // Press Back #2 while both flushes are still in flight.
  const secondBack = nav.navigation.goBack()
  assert.equal(secondBack.prevented, true)

  // Label succeeds (clearing its draft) while Name fails -> stays on screen showing ErrorNote.
  roleGate.resolve({})
  nameGate.reject(new Error('Name Taken is not available'))
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)

  assert.equal(nav.isRemoved(), false, 'stays on screen to show ErrorNote for failed sibling')
  assert.ok(textContents(tree).includes('Name Taken is not available'))
  assert.equal(findInputByPlaceholder(tree, 'Bob').props.value, 'Taken')

  // Subsequent back after seeing the error leaves directly.
  const thirdBack = nav.navigation.goBack()
  assert.equal(thirdBack.prevented, false)
  assert.equal(nav.isRemoved(), true)
  harness.unmount()
})

test('fast blur-time failure before Back click keeps draft and ErrorNote on screen without retrying, then next back leaves', async () => {
  const writes: Record<string, unknown>[] = []
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (_name, body) => {
    writes.push(body)
    throw new Error('Name Taken is not available')
  })
  const routeKey = 'BotEdit-blur-fail'
  const props = { route: { key: routeKey, params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // Simulates Web mousedown blur rejecting fast before mouseup fires Back.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)

  assert.equal(writes.length, 1, 'blur attempted the write once')
  assert.equal(harness.isRemovePrevented(routeKey), true, 'unconfirmed blur failure still blocks immediate Back removal')
  assert.ok(textContents(tree).includes('Name Taken is not available'))

  const firstBack = nav.navigation.goBack()
  assert.equal(firstBack.prevented, true, 'first Back after blur failure keeps user on screen with draft and ErrorNote')
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.equal(nav.isRemoved(), false)
  assert.equal(writes.length, 1, 'confirming blur refusal on Back does not re-send the already-failed write')
  assert.equal(findInputByPlaceholder(tree, 'Bob').props.value, 'Taken', 'draft stays intact')
  assert.ok(textContents(tree).includes('Name Taken is not available'), 'ErrorNote stays visible')
  assert.equal(harness.isRemovePrevented(routeKey), false, 'confirmed refusal disarms preventNativeDismiss for next Back')

  const secondBack = nav.navigation.goBack()
  assert.equal(secondBack.prevented, false, 'second Back leaves directly')
  assert.equal(nav.isRemoved(), true)
  await flushMicrotasks()
  assert.equal(writes.length, 1, 'does not retry the already-failed save on back or unmount')
  harness.unmount()
})

test('changing entity id in place invalidates an in-flight flush from the previous entity', async () => {
  const saveGate = deferred<unknown>()
  const nav = createNavigation()
  const team = {
    bots: [
      { id: 'b1', name: 'Alice', role: 'Research lead', instructions: 'Help the team.' },
      { id: 'b2', name: 'Bob', role: 'Ops', instructions: 'Run ops.' },
    ],
    rooms: [],
  }
  const harness = createHarness(team, async () => saveGate.promise)
  const tree = harness.render('BotEdit', { route: { key: 'BotEdit-swap', params: { botId: 'b1' } }, navigation: nav.navigation })

  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Alice2')
  const back = nav.navigation.goBack()
  assert.equal(back.prevented, true)

  // Switch route.params.botId in place to 'b2' without unmounting BotEdit while 'b1' flush is in flight.
  harness.render('BotEdit', { route: { key: 'BotEdit-swap', params: { botId: 'b2' } }, navigation: nav.navigation })

  // Old flush settles after entity switch: must NOT dismiss 'b2'.
  saveGate.resolve({})
  await flushMicrotasks()

  assert.equal(nav.dispatched.length, 0, 'invalidated flush from b1 does not dispatch leave for b2')
  assert.equal(nav.isRemoved(), false, 'b2 stays open')
  harness.unmount()
})

test('failed beforeRemove flush on unfocused screen surfaces Alert.alert in addition to inline error', async () => {
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async () => {
    throw new Error('Network unreachable')
  })
  const props = { route: { key: 'BotEdit-unfocused', params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
  // User pushes a child screen (e.g. Settings/Folder) without blurring, so BotEdit stays mounted but unfocused.
  nav.setFocused(false)
  const pop = nav.navigation.popToChat()
  assert.equal(pop.prevented, true)
  await flushMicrotasks()

  assert.equal(nav.isRemoved(), false)
  assert.deepEqual(harness.alerts, [['Not saved', 'Network unreachable']], 'alerts immediately when error is hidden under child screen')
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Network unreachable'), 'also sets inline ErrorNote for when user backs out')
  harness.unmount()
})

test('empty required Name field is treated as clean and does not force retrying an already-failed sibling field on back', async () => {
  const writes: Record<string, unknown>[] = []
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (_name, body) => {
    writes.push(body)
    if ('role' in body) throw new Error('Label rejected')
    return {}
  })
  const routeKey = 'BotEdit-req-empty'
  const props = { route: { key: routeKey, params: { botId: 'b1' } }, navigation: nav.navigation }
  const tree = harness.render('BotEdit', props)

  // Label fails on flush -> canLeave() === true.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('BadLabel')
  const firstBack = nav.navigation.goBack()
  assert.equal(firstBack.prevented, true)
  await flushMicrotasks()
  assert.equal(writes.length, 1)
  assert.equal(nav.isRemoved(), false)
  assert.equal(harness.isRemovePrevented(routeKey), false)

  // User clears required Name field to whitespace -> must still report clean and not re-arm preventRemove.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('   ')
  assert.equal(harness.isRemovePrevented(routeKey), false, 'empty required field does not re-enable preventNativeDismiss')

  const back = nav.navigation.goBack()
  assert.equal(back.prevented, false, 'back leaves directly without retrying already-failed Label')
  assert.equal(nav.isRemoved(), true)
  assert.equal(writes.length, 1)
  harness.unmount()
})

test('unlock/canceled retries on first back after blur, but allows leaving on next back after flush cancel without trapping', async () => {
  // 1. Blur-initiated unlock/canceled keeps preventNativeDismiss armed and retries on first Back.
  {
    let attempt = 0
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async (_name, body) => {
      writes.push(body)
      attempt += 1
      if (attempt === 1) {
        const err = new Error('Canceled') as Error & { code?: string }
        err.code = 'unlock/canceled'
        throw err
      }
      return {}
    })
    const routeKey = 'BotEdit-unlock-blur-cancel'
    const props = { route: { key: routeKey, params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('NewName')
    findInputByPlaceholder(tree, 'Bob').props.onBlur()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)

    assert.equal(writes.length, 1)
    assert.equal(findInputByPlaceholder(tree, 'Bob').props.value, 'NewName', 'keeps draft intact after blur unlock cancel')
    assert.equal(harness.isRemovePrevented(routeKey), true, 'blur unlock cancel keeps preventNativeDismiss armed')

    // First Back retries saving and leaves once unlocked save succeeds.
    const firstBack = nav.navigation.goBack()
    assert.equal(firstBack.prevented, true, 'first back intercepts to retry save after blur unlock cancel')
    await flushMicrotasks()

    assert.equal(writes.length, 2, 'retried update-bot on first back')
    assert.equal(nav.isRemoved(), true, 'leaves once unlocked save succeeds')
    harness.unmount()
  }

  // 2. Flush-initiated unlock/canceled stays on screen, disarms preventNativeDismiss, and allows next Back to leave without looping or retrying on unmount.
  {
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async (_name, body) => {
      writes.push(body)
      const err = new Error('Canceled') as Error & { code?: string }
      err.code = 'unlock/canceled'
      throw err
    })
    const routeKey = 'BotEdit-unlock-flush-cancel'
    const props = { route: { key: routeKey, params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('NewName')
    assert.equal(harness.isRemovePrevented(routeKey), true)

    // First back triggers unlock during beforeRemove flush, user cancels unlock prompt.
    const firstBack = nav.navigation.goBack()
    assert.equal(firstBack.prevented, true)
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)

    assert.equal(writes.length, 1)
    assert.equal(nav.isRemoved(), false, 'stays on screen after canceling unlock on flush')
    assert.equal(findInputByPlaceholder(tree, 'Bob').props.value, 'NewName', 'keeps draft intact')
    assert.equal(harness.isRemovePrevented(routeKey), false, 'disarms preventNativeDismiss so user is not trapped')

    // Second back leaves directly without re-prompting unlock.
    const secondBack = nav.navigation.goBack()
    assert.equal(secondBack.prevented, false, 'second back leaves without trapping user')
    assert.equal(nav.isRemoved(), true)
    harness.unmount()
    await flushMicrotasks()
    assert.equal(writes.length, 1, 'unmount after flush-cancel does not re-trigger unlock')
  }

  // 3. Editing the draft after a flush-cancel re-arms preventNativeDismiss and flushes on Back.
  {
    let attempt = 0
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async (_name, body) => {
      writes.push(body)
      attempt += 1
      if (attempt === 1) {
        const err = new Error('Canceled') as Error & { code?: string }
        err.code = 'unlock/canceled'
        throw err
      }
      return {}
    })
    const routeKey = 'BotEdit-unlock-flush-edit'
    const props = { route: { key: routeKey, params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('NewName')
    nav.navigation.goBack()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.equal(harness.isRemovePrevented(routeKey), false)

    // Editing clears canceledOnFlush and re-arms preventNativeDismiss.
    findInputByPlaceholder(tree, 'Bob').props.onChangeText('NewName2')
    assert.equal(harness.isRemovePrevented(routeKey), true)
    const retryBack = nav.navigation.goBack()
    assert.equal(retryBack.prevented, true)
    await flushMicrotasks()
    assert.equal(writes.length, 2)
    assert.equal(nav.isRemoved(), true)
    harness.unmount()
  }
})

test('reverting a refused field clears ErrorNote unless another field failed or a non-field error is active', async () => {
  // 1. Single refused field reverted to saved value clears ErrorNote without sending a write.
  {
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async (_name, body) => {
      writes.push(body)
      if (body.name === 'BadName') throw new Error('Bad name')
      return {}
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('BadName')
    findInputByPlaceholder(tree, 'Bob').props.onBlur()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.ok(textContents(tree).includes('Bad name'))
    assert.equal(writes.length, 1)

    // Revert Name back to saved value 'Chief' and blur.
    findInputByPlaceholder(tree, 'Bob').props.onChangeText('Chief')
    findInputByPlaceholder(tree, 'Bob').props.onBlur()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.equal(writes.length, 1, 'reverting to saved value sends no write')
    assert.equal(textContents(tree).includes('Bad name'), false, 'ErrorNote clears when refused field reverts to saved value')
    harness.unmount()
  }

  // 2. Reverting one refused field does NOT clear ErrorNote while another sibling field is still refused.
  {
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async (_name, body) => {
      writes.push(body)
      if (body.name === 'BadName') throw new Error('Bad name')
      if (body.role === 'BadRole') throw new Error('Bad role')
      return {}
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('BadName')
    findInputByPlaceholder(tree, 'Bob').props.onBlur()
    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('BadRole')
    findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.ok(textContents(tree).includes('Bad role'))
    assert.equal(writes.length, 2)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('Chief')
    findInputByPlaceholder(tree, 'Bob').props.onBlur()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.equal(writes.length, 2)
    assert.ok(textContents(tree).includes('Bad role'), 'ErrorNote stays while sibling field is still refused')

    // Reverting the remaining refused sibling clears ErrorNote.
    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Research lead')
    findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.equal(writes.length, 2)
    assert.equal(textContents(tree).includes('Bad role'), false, 'ErrorNote clears once last refused field reverts')
    harness.unmount()
  }

  // 3. Reverting a refused field does NOT clear a non-field error (e.g. switch failure).
  {
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async (name, body) => {
      writes.push({ name, ...body })
      if (body.name === 'BadName') throw new Error('Bad name')
      if (name === 'set-main') throw new Error('Cannot change main bot')
      return {}
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('BadName')
    findInputByPlaceholder(tree, 'Bob').props.onBlur()
    await flushMicrotasks()
    const mainSwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && n.props.accessibilityLabel === 'Main Bot')
    assert.ok(mainSwitch)
    mainSwitch.props.onPress()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.ok(textContents(tree).includes('Cannot change main bot'))
    assert.equal(writes.length, 2)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('Chief')
    findInputByPlaceholder(tree, 'Bob').props.onBlur()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.equal(writes.length, 2, 'reverting to Chief sends no write')
    assert.ok(textContents(tree).includes('Cannot change main bot'), 'non-field error is preserved when field reverts')
    harness.unmount()
  }
})

test('back or blur during in-flight delete does not mark unsaved draft as failed when delete fails', async () => {
  const writes: { name: string; body: Record<string, unknown> }[] = []
  let rejectDelete!: (err: Error) => void
  const nav = createNavigation()
  const harness = createHarness(botTeam(), (name, body) => {
    writes.push({ name, body: { ...body } })
    if (name === 'delete-bot') {
      return new Promise((_resolve, reject) => { rejectDelete = reject })
    }
    return Promise.resolve({})
  })
  const routeKey = 'BotEdit-delete-race'
  const props = { route: { key: routeKey, params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // Edit Label without blurring, then trigger Delete Bot (in flight).
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('UnsavedRole')
  assert.equal(harness.isRemovePrevented(routeKey), true)
  const deleteRow = collectNodes(tree).find(n => n.type === 'Pressable' && textContents(n).includes('Delete Bot'))
  assert.ok(deleteRow)
  deleteRow.props.onPress()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].name, 'delete-bot')

  // User taps Back while delete-bot is still in flight -> skipped without sending update-bot or marking failed.
  const backDuringDelete = nav.navigation.goBack()
  assert.equal(backDuringDelete.prevented, true)
  await flushMicrotasks()
  assert.equal(writes.length, 1, 'no update-bot sent while delete-bot is in flight')
  assert.equal(harness.isRemovePrevented(routeKey), true, 'draft is not marked failed by skipped flush during delete')

  // Delete fails -> deleting.current resets to false; next Back flushes and saves the draft.
  rejectDelete(new Error('Delete failed'))
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Delete failed'))
  assert.equal(harness.isRemovePrevented(routeKey), true)

  const backAfterFail = nav.navigation.goBack()
  assert.equal(backAfterFail.prevented, true, 'subsequent back flushes unsaved draft instead of silently discarding it')
  await flushMicrotasks()
  assert.equal(writes.length, 2)
  assert.deepEqual(writes[1], { name: 'update-bot', body: { id: 'b1', role: 'UnsavedRole' } })
  assert.equal(nav.isRemoved(), true)
  harness.unmount()
})

test('clearing a required Field while an earlier save is in flight waits for the in-flight save before leaving', async () => {
  // 1. In-flight save succeeds -> beforeRemove waits until it resolves, then clears empty draft and leaves.
  {
    const writes: Record<string, unknown>[] = []
    let resolveSave!: () => void
    const nav = createNavigation()
    const harness = createHarness(botTeam(), (_name, body) => {
      writes.push(body)
      return new Promise<Record<string, unknown>>(resolve => {
        resolveSave = () => resolve({})
      })
    })
    const routeKey = 'BotEdit-required-inflight-ok'
    const props = { route: { key: routeKey, params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('Bob')
    findInputByPlaceholder(tree, 'Bob').props.onBlur()
    assert.equal(writes.length, 1)

    // Clear required Name to '' while 'Bob' is still in flight, then press Back.
    findInputByPlaceholder(tree, 'Bob').props.onChangeText('')
    const back = nav.navigation.goBack()
    assert.equal(back.prevented, true, 'beforeRemove waits for in-flight save')
    await flushMicrotasks()
    assert.equal(nav.isRemoved(), false, 'does not leave while in-flight save is still pending')

    resolveSave()
    await flushMicrotasks()
    assert.equal(nav.isRemoved(), true, 'leaves once in-flight save resolves')
    harness.unmount()
  }

  // 2. In-flight save fails -> beforeRemove waits, stays on screen with ErrorNote, and clears empty draft so next Back leaves.
  {
    let rejectSave!: (err: Error) => void
    const nav = createNavigation()
    const harness = createHarness(botTeam(), () => new Promise((_resolve, reject) => {
      rejectSave = reject
    }))
    const routeKey = 'BotEdit-required-inflight-fail'
    const props = { route: { key: routeKey, params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('Bob')
    findInputByPlaceholder(tree, 'Bob').props.onBlur()
    findInputByPlaceholder(tree, 'Bob').props.onChangeText('')

    const back = nav.navigation.goBack()
    assert.equal(back.prevented, true)
    await flushMicrotasks()
    assert.equal(nav.isRemoved(), false)

    rejectSave(new Error('Name taken'))
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.equal(nav.isRemoved(), false, 'stays on screen when in-flight save fails')
    assert.ok(textContents(tree).includes('Name taken'), 'shows ErrorNote from failed in-flight save')
    assert.equal(findInputByPlaceholder(tree, 'Bob').props.value, 'Chief', 'reverts empty required draft to saved value')
    assert.equal(harness.isRemovePrevented(routeKey), false, 'disarms preventNativeDismiss once empty draft clears')

    const nextBack = nav.navigation.goBack()
    assert.equal(nextBack.prevented, false)
    assert.equal(nav.isRemoved(), true)
    harness.unmount()
  }
})

test('unfocused BotEdit and GroupSettings do not raise read-only alert when entity disappears on unmount', async () => {
  // 1. BotEdit: unfocused with dirty draft -> team switches to readOnly computer without bot b1 -> Field unmounts without alerting.
  {
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async (_name, body) => {
      writes.push(body)
      return {}
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('UnsavedRole')
    nav.setFocused(false)

    // Switch to another computer where readOnly=true and bot b1 does not exist.
    harness.setTeam({ ...botTeam(), readOnly: 'Opened in another window', bots: [] })
    tree = harness.render('BotEdit', props)
    await flushMicrotasks()

    assert.equal(writes.length, 0, 'no update-bot sent for gone bot')
    assert.deepEqual(harness.alerts, [], 'no spurious read-only alert when bot is already gone')
    harness.unmount()
  }

  // 2. GroupSettings: unfocused with dirty draft -> team switches to readOnly computer without room r1 -> Field unmounts without alerting.
  {
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const harness = createHarness(groupTeam(), async (_name, body) => {
      writes.push(body)
      return {}
    })
    const props = { route: { params: { roomId: 'r1' } }, navigation: nav.navigation }
    let tree = harness.render('GroupSettings', props)

    findInputByPlaceholder(tree, 'Name after members').props.onChangeText('UnsavedGroup')
    nav.setFocused(false)

    // Switch to another computer where readOnly=true and room r1 does not exist.
    harness.setTeam({ ...groupTeam(), readOnly: 'Opened in another window', rooms: [] })
    tree = harness.render('GroupSettings', props)
    await flushMicrotasks()

    assert.equal(writes.length, 0, 'no update-room sent for gone group')
    assert.deepEqual(harness.alerts, [], 'no spurious read-only alert when group is already gone')
    harness.unmount()
  }
})

test('useFieldFlush does not loop PreventRemoveContext effect when context object identity changes on notifyPreventRemove', async () => {
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async () => ({}))
  const routeKey = 'BotEdit-prevent-identity'
  const props = { route: { key: routeKey, params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)
  const afterMount = harness.preventRemoveNotifyCount()
  assert.equal(afterMount, 0, 'clean initial mount does not notify PreventRemoveContext')

  // Unmounting a clean screen also does not notify PreventRemoveContext.
  harness.unmount()
  assert.equal(harness.preventRemoveNotifyCount(), 0, 'clean unmount does not notify PreventRemoveContext')

  // Re-mount cleanly and verify re-renders remain silent until a field becomes dirty.
  tree = harness.render('BotEdit', props)
  tree = harness.render('BotEdit', props)
  assert.equal(harness.preventRemoveNotifyCount(), 0, 'clean re-renders do not notify PreventRemoveContext')

  // Typing a draft calls notifyPreventRemove once (publishing a new context object); subsequent re-renders stay stable.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
  assert.equal(harness.isRemovePrevented(routeKey), true)
  const afterDirty = harness.preventRemoveNotifyCount()
  assert.equal(afterDirty, 1)

  tree = harness.render('BotEdit', props)
  tree = harness.render('BotEdit', props)
  assert.equal(harness.preventRemoveNotifyCount(), afterDirty, 're-renders after dirty notifyPreventRemove do not loop')
  assert.equal(harness.isRemovePrevented(routeKey), true)

  harness.unmount()
  assert.equal(harness.isRemovePrevented(routeKey), false)
  assert.equal(harness.preventRemoveNotifyCount(), afterDirty + 1, 'unmounting a dirty screen clears PreventRemoveContext once')
})

test('stale required-field pending callback does not clear draft or bypass isDirty while a newer save is in flight', async () => {
  const write1 = deferred<unknown>()
  const write2 = deferred<unknown>()
  const writes: Record<string, unknown>[] = []
  const nav = createNavigation()
  const harness = createHarness(botTeam(), (_name, body) => {
    writes.push(body)
    if (body.name === 'Bob') return write1.promise
    if (body.name === 'Charlie') return write2.promise
    return Promise.resolve({})
  })
  const routeKey = 'BotEdit-required-stale-pending'
  const props = { route: { key: routeKey, params: { botId: 'b1' } }, navigation: nav.navigation }
  const tree = harness.render('BotEdit', props)

  // 1. Type 'Bob' and blur -> write1 starts.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Bob')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  assert.equal(writes.length, 1)

  // 2. While write1 is in flight, clear Name to '' and blur -> attaches write1.promise.then(...).
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()

  // 3. Before write1 settles, type 'Charlie' and blur -> write2 starts; then clear Name to ''.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Charlie')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  assert.equal(writes.length, 2)
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('')

  // 4. write1 settles while write2 is still in flight -> must NOT clear draft or disarm beforeRemove.
  write1.resolve({})
  await flushMicrotasks()
  assert.equal(harness.isRemovePrevented(routeKey), true, 'preventRemove stays armed while write2 is in flight')

  // 5. User taps Back -> must wait for write2 instead of leaving immediately.
  const back = nav.navigation.goBack()
  assert.equal(back.prevented, true, 'beforeRemove waits for write2')
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), false, 'stays on screen while write2 is pending')

  // 6. write2 settles -> leaves cleanly.
  write2.resolve({})
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), true, 'leaves once write2 resolves')
  harness.unmount()
})

test('duty text Field unmount save after duty switch-on failure rollback does not clear switch ErrorNote', async () => {
  const switchGate = deferred<unknown>()
  const writes: Record<string, unknown>[] = []
  const nav = createNavigation()
  const baseTeam = botTeam()
  let harness!: ReturnType<typeof createHarness>
  harness = createHarness(baseTeam, async (name, body) => {
    writes.push(body)
    const duty = body.duty as { on?: boolean; text?: string } | undefined
    if (duty && duty.on === true && !('text' in duty)) {
      // Optimistically enable duty so the text Field mounts immediately.
      harness.setTeam(optimistic(harness.getTeam() as any, name, body) as unknown as Record<string, unknown>)
      return switchGate.promise
    }
    return {}
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // 1. Toggle "Finds its own work" ON -> optimistic update mounts text Field.
  const dutySwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
  assert.ok(dutySwitch)
  dutySwitch.props.onPress()
  tree = harness.render('BotEdit', props)

  // 2. While switch-on write is in flight, type into "What it takes care of".
  const dutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
  dutyInput.props.onChangeText('Check CI')

  // 3. Switch-on write fails and optimistic state rolls back (bot.duty = undefined).
  switchGate.reject(new Error('Duty switch failed'))
  harness.setTeam(baseTeam)
  await flushMicrotasks()

  // 4. Re-render unmounts the text Field, triggering unmount saveField({ duty: { text: 'Check CI', on: false } }).
  tree = harness.render('BotEdit', props)
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)

  assert.equal(writes.length, 2, 'switch write + unmount text write both ran')
  assert.deepEqual(JSON.parse(JSON.stringify(writes[1])), { id: 'b1', duty: { text: 'Check CI', on: false } })
  assert.ok(textContents(tree).includes('Duty switch failed'), 'unmount save with on:false must not clear switch failure ErrorNote')
  harness.unmount()
})

test('back with a new dirty field flushes only new dirty fields and does not retry already-failed or flush-canceled sibling fields', async () => {
  // 1. Sibling field already failed on flush -> editing another field and pressing Back only flushes the new field.
  {
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async (_name, body) => {
      writes.push(body)
      if (body.name === 'Taken') throw new Error('Name Taken is not available')
      return {}
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
    const firstBack = nav.navigation.goBack()
    assert.equal(firstBack.prevented, true)
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.equal(writes.length, 1)
    assert.equal(nav.isRemoved(), false)
    assert.ok(textContents(tree).includes('Name Taken is not available'))

    // Edit Label (without touching failed Name) and press Back.
    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('NewRole')
    const back = nav.navigation.goBack()
    assert.equal(back.prevented, true)
    await flushMicrotasks()

    assert.equal(writes.length, 2, 'only Label is flushed; already-failed Name is not retried')
    assert.deepEqual({ ...writes[1] }, { id: 'b1', role: 'NewRole' })
    assert.equal(nav.isRemoved(), true, 'leaves cleanly after Label saves')
    harness.unmount()
  }

  // 2. Sibling field had unlock/canceled on a previous flush -> editing another field and pressing Back does not re-prompt unlock for it.
  {
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), async (_name, body) => {
      writes.push(body)
      if ('name' in body) {
        const err = new Error('Canceled') as Error & { code: string }
        err.code = 'unlock/canceled'
        throw err
      }
      return {}
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    const tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Bob').props.onChangeText('Alice2')
    const firstBack = nav.navigation.goBack()
    assert.equal(firstBack.prevented, true)
    await flushMicrotasks()
    assert.equal(nav.isRemoved(), false)
    assert.equal(writes.length, 1)

    // Edit Label and press Back -> should flush Label only, not re-trigger unlock for Name.
    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops2')
    const secondBack = nav.navigation.goBack()
    assert.equal(secondBack.prevented, true)
    await flushMicrotasks()

    assert.equal(writes.length, 2, 'only Label is flushed; flush-canceled Name is not retried')
    assert.deepEqual({ ...writes[1] }, { id: 'b1', role: 'Ops2' })
    assert.equal(nav.isRemoved(), true, 'leaves cleanly after Label saves')
    harness.unmount()
  }
})

test('dutyOn ref is restored when SwitchRow off-toggle fails with unlock/canceled or identical error without re-render', async () => {
  // 1. unlock/canceled on SwitchRow off-toggle.
  {
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const team = botTeam({ duty: { on: true, text: 'Old' } })
    const harness = createHarness(team, async (_name, body) => {
      writes.push(body)
      const duty = body.duty as { on?: boolean; text?: string } | undefined
      if (duty && duty.on === false && duty.text === undefined) {
        const err = new Error('Canceled') as Error & { code: string }
        err.code = 'unlock/canceled'
        throw err
      }
      return {}
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    const tree = harness.render('BotEdit', props)

    const dutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
    dutyInput.props.onChangeText('New')

    // Turn off 'Finds its own work' -> unlock/canceled (no re-render).
    const dutySwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
    assert.ok(dutySwitch)
    dutySwitch.props.onPress()
    await flushMicrotasks()
    assert.equal(writes.length, 1)

    // Now blur duty Field without re-rendering BotEdit: must send on: true (not stale false).
    dutyInput.props.onBlur()
    await flushMicrotasks()
    assert.equal(writes.length, 2)
    assert.deepEqual(JSON.parse(JSON.stringify(writes[1])), { id: 'b1', duty: { text: 'New', on: true } })
    harness.unmount()
  }

  // 2. Identical error string on SwitchRow off-toggle (React state bailout, no re-render).
  {
    const writes: Record<string, unknown>[] = []
    const nav = createNavigation()
    const team = botTeam({ duty: { on: true, text: 'Old' } })
    const harness = createHarness(team, async (_name, body) => {
      writes.push(body)
      const duty = body.duty as { on?: boolean; text?: string } | undefined
      if (body.role === 'BadRole' || (duty && duty.on === false && duty.text === undefined)) {
        throw new Error('Same error')
      }
      return {}
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    // Seed error = 'Same error' so toggling duty off hits identical error string.
    const dutySwitch1 = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
    assert.ok(dutySwitch1)
    dutySwitch1.props.onPress()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.ok(textContents(tree).includes('Same error'))

    const dutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
    dutyInput.props.onChangeText('New2')

    // Toggle off again -> identical 'Same error' (no re-render).
    const dutySwitch2 = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
    assert.ok(dutySwitch2)
    dutySwitch2.props.onPress()
    await flushMicrotasks()

    // Blur duty Field without re-rendering: must send on: true and clear ErrorNote.
    dutyInput.props.onBlur()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.deepEqual(JSON.parse(JSON.stringify(writes[writes.length - 1])), { id: 'b1', duty: { text: 'New2', on: true } })
    assert.ok(!textContents(tree).includes('Same error'), 'keepError must be false after dutyOn is restored to true')
    harness.unmount()
  }

  // 3. Optimistic setTeam (on: false) + re-render + failure rollback (on: true) + re-render.
  {
    const writes: Record<string, unknown>[] = []
    const toggleGate = deferred<unknown>()
    const nav = createNavigation()
    const initialTeam = botTeam({ duty: { on: true, text: 'Old' } })
    let harness!: ReturnType<typeof createHarness>
    harness = createHarness(initialTeam, (_name, body) => {
      writes.push(body)
      const duty = body.duty as { on?: boolean; text?: string } | undefined
      if (duty && duty.on === false && duty.text === undefined) {
        harness.setTeam(botTeam({ duty: { on: false, text: 'Old' } }))
        return toggleGate.promise.catch(err => {
          harness.setTeam(botTeam({ duty: { on: true, text: 'Old' } }))
          throw err
        })
      }
      return Promise.resolve({})
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    const dutySwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
    assert.ok(dutySwitch)
    dutySwitch.props.onPress()
    // Optimistic re-render unmounts the duty text Field (on: false).
    tree = harness.render('BotEdit', props)
    assert.equal(collectNodes(tree).find(n => n.type === 'TextInput' && n.props.placeholder === 'What should it take care of? Leave this empty and it asks you.'), undefined)

    // Host rejects -> rollback re-renders BotEdit with duty.on = true and re-mounts Field.
    toggleGate.reject(new Error('Toggle rejected'))
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)
    assert.ok(textContents(tree).includes('Toggle rejected'))

    const remountedInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
    assert.ok(remountedInput)
    remountedInput.props.onChangeText('AfterRollback')
    remountedInput.props.onBlur()
    await flushMicrotasks()
    tree = harness.render('BotEdit', props)

    assert.deepEqual(JSON.parse(JSON.stringify(writes[writes.length - 1])), { id: 'b1', duty: { text: 'AfterRollback', on: true } })
    assert.ok(!textContents(tree).includes('Toggle rejected'), 'subsequent duty text save after rollback clears error')
    harness.unmount()
  }
})

test('turning duty off clears a superseded duty-text field error when unmount save succeeds', async () => {
  const writes: Record<string, unknown>[] = []
  const firstTextGate = deferred<unknown>()
  const nav = createNavigation()
  let harness!: ReturnType<typeof createHarness>
  harness = createHarness(botTeam({ duty: { on: true, text: 'Old' } }), (_name, body) => {
    writes.push(body)
    const duty = body.duty as { on?: boolean; text?: string } | undefined
    if (duty?.text === 'BadText') return firstTextGate.promise
    if (duty && duty.on === false && duty.text === undefined) {
      harness.setTeam(botTeam({ duty: { on: false, text: 'Old' } }))
      return Promise.resolve({})
    }
    return Promise.resolve({})
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // 1. Start an in-flight duty text save that will fail.
  const dutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
  dutyInput.props.onChangeText('BadText')
  dutyInput.props.onBlur()

  // 2. Edit duty text to 'GoodText' (unblurred), then turn 'Finds its own work' off.
  dutyInput.props.onChangeText('GoodText')
  const dutySwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
  assert.ok(dutySwitch)
  dutySwitch.props.onPress()

  // 3. First write fails before the unmount save resolves.
  firstTextGate.reject(new Error('Old duty text error'))
  await flushMicrotasks()
  // Optimistic re-render unmounts the duty text Field, triggering unmount save { text: 'GoodText', on: false }.
  tree = harness.render('BotEdit', props)
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)

  assert.deepEqual(JSON.parse(JSON.stringify(writes[writes.length - 1])), { id: 'b1', duty: { text: 'GoodText', on: false } })
  assert.ok(!textContents(tree).includes('Old duty text error'), 'unmount save clears superseded duty-text field error')
  harness.unmount()
})

test('turning duty off clears an unrelated non-field error when unmount save succeeds', async () => {
  const writes: { name: string; body: Record<string, unknown> }[] = []
  const toggleGate = deferred<unknown>()
  const nav = createNavigation()
  let harness!: ReturnType<typeof createHarness>
  harness = createHarness(botTeam({ duty: { on: true, text: 'Old' } }), (name, body) => {
    writes.push({ name, body })
    if (name === 'set-main') return Promise.reject(new Error('Cannot change main bot'))
    const duty = body.duty as { on?: boolean; text?: string } | undefined
    if (duty && duty.on === false && duty.text === undefined) {
      harness.setTeam(botTeam({ duty: { on: false, text: 'Old' } }))
      return toggleGate.promise
    }
    return Promise.resolve({})
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // 1. Edit duty text (unblurred) and turn 'Finds its own work' off while toggle is in flight.
  const dutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
  dutyInput.props.onChangeText('GoodText')
  const dutySwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
  assert.ok(dutySwitch)
  dutySwitch.props.onPress()
  // Optimistic re-render unmounts the duty text Field, queueing unmount save behind toggleGate.
  tree = harness.render('BotEdit', props)

  // 2. While duty toggle is in flight, an unrelated non-field write (set-main) fails.
  const mainSwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Main Bot'))
  assert.ok(mainSwitch)
  mainSwitch.props.onPress()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Cannot change main bot'))

  // 3. Duty toggle succeeds (does not clear the newer set-main error), then unmount save starts and succeeds.
  toggleGate.resolve({})
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)

  assert.deepEqual(JSON.parse(JSON.stringify(writes[writes.length - 1])), { name: 'update-bot', body: { id: 'b1', duty: { text: 'GoodText', on: false } } })
  assert.ok(!textContents(tree).includes('Cannot change main bot'), 'keepError only preserves duty toggle errors, not unrelated set-main errors')
  harness.unmount()
})

test('fixing or reverting the second failed Field switches ErrorNote to the remaining failed Field error', async () => {
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (_name, body) => {
    if (body.name === 'BadName') throw new Error('Error A')
    if (body.role === 'BadRole') throw new Error('Error B')
    return {}
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // 1. Fail Name ('Error A'), then fail Label ('Error B').
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('BadName')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Error A'))

  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('BadRole')
  findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Error B'))

  // 2. Fix Label and blur -> ErrorNote must switch from stale 'Error B' to remaining 'Error A'.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('GoodRole')
  findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Error A'), 'ErrorNote shows remaining failed field error')
  assert.ok(!textContents(tree).includes('Error B'), 'stale error from fixed field is replaced')

  // 3. Fail Label again ('Error B'), then revert Label back to saved value -> ErrorNote switches back to 'Error A'.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('BadRole')
  findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Error B'))

  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Research lead')
  findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Error A'), 'reverting second failed field restores first failed field error')
  assert.ok(!textContents(tree).includes('Error B'))
  harness.unmount()
})

test('clearing a required Field while unlock is pending and canceling unlock on Back reverts cleanly and leaves', async () => {
  const unlockGate = deferred<unknown>()
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async () => unlockGate.promise)
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // Edit required Name and blur -> pending unlock.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('NewName')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()

  // Clear Name to empty and press Back.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('')
  const back = nav.navigation.goBack()
  assert.equal(back.prevented, true, 'waits for in-flight unlock')

  // Cancel unlock -> empty required field reverts to saved value and Back leaves cleanly.
  const cancelErr = new Error('Canceled') as Error & { code: string }
  cancelErr.code = 'unlock/canceled'
  unlockGate.reject(cancelErr)
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)

  assert.equal(nav.isRemoved(), true, 'leaves cleanly instead of silently trapping on a clean form with no ErrorNote')
  assert.equal(findInputByPlaceholder(tree, 'Bob').props.value, 'Chief')
  harness.unmount()
})

test('editing a blur-refused Field away and back after an intervening non-field save retries cleanly on Back', async () => {
  const calls: Array<{ name: string; body: Record<string, unknown> }> = []
  const nav = createNavigation()
  const harness = createHarness(botTeam(), async (name, body) => {
    calls.push({ name, body })
    if (body.name === 'Taken') throw new Error('Name Taken is not available')
    return {}
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // 1. Edit Name='Taken' and blur -> fails and shows ErrorNote.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Name Taken is not available'))

  // 2. Edit Name='Taken2' without blurring -> clears stale refused state.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken2')
  tree = harness.render('BotEdit', props)

  // 3. Tap a non-field control (Private switch) -> succeeds and clears ErrorNote.
  const privateSwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Private'))
  assert.ok(privateSwitch)
  privateSwitch.props.onPress()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(!textContents(tree).includes('Name Taken is not available'), 'intervening non-field save clears ErrorNote')

  // 4. Edit Name back to 'Taken' without blurring and tap Back -> retries cleanly and re-surfaces ErrorNote.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  const back1 = nav.navigation.goBack()
  assert.equal(back1.prevented, true, 'first Back attempts to save instead of silently blocking')
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.equal(calls.filter(c => c.body.name === 'Taken').length, 2, 're-sent the write cleanly on flush')
  assert.ok(textContents(tree).includes('Name Taken is not available'), 'ErrorNote is re-surfaced')
  assert.equal(nav.isRemoved(), false)

  // Second Back leaves cleanly.
  const back2 = nav.navigation.goBack()
  assert.equal(back2.prevented, false)
  assert.equal(nav.isRemoved(), true)
  harness.unmount()

  // Also verify editing Taken -> Taken2 -> Chief (saved value) and blurring still clears ErrorNote via onRevert.
  const nav2 = createNavigation()
  const harness2 = createHarness(botTeam(), async (_name, body) => {
    if (body.name === 'Taken') throw new Error('Name Taken is not available')
    return {}
  })
  const props2 = { route: { params: { botId: 'b1' } }, navigation: nav2.navigation }
  let tree2 = harness2.render('BotEdit', props2)
  findInputByPlaceholder(tree2, 'Bob').props.onChangeText('Taken')
  findInputByPlaceholder(tree2, 'Bob').props.onBlur()
  await flushMicrotasks()
  tree2 = harness2.render('BotEdit', props2)
  assert.ok(textContents(tree2).includes('Name Taken is not available'))

  findInputByPlaceholder(tree2, 'Bob').props.onChangeText('Taken2')
  findInputByPlaceholder(tree2, 'Bob').props.onChangeText('Chief')
  findInputByPlaceholder(tree2, 'Bob').props.onBlur()
  await flushMicrotasks()
  tree2 = harness2.render('BotEdit', props2)
  assert.ok(!textContents(tree2).includes('Name Taken is not available'), 'reverting to saved value after intermediate edits still clears ErrorNote')
  harness2.unmount()
})

test('out-of-order rejection of an older same-field write after a newer write succeeds does not set ErrorNote or alert', async () => {
  const write1 = deferred<unknown>()
  const write2 = deferred<unknown>()
  const nav = createNavigation()
  const harness = createHarness(botTeam(), (_name, body) => {
    if (body.name === 'Bad1') return write1.promise
    if (body.name === 'Bob') return write2.promise
    return Promise.resolve({})
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // Start write1 ('Bad1'), then supersede with write2 ('Bob').
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Bad1')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Bob')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()

  // write2 resolves BEFORE write1 rejects (out-of-order settlement).
  write2.resolve({})
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(!textContents(tree).includes('Stale failure'))

  // Now write1 rejects -> must be ignored without polluting ErrorNote or alerting.
  write1.reject(new Error('Stale failure'))
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(!textContents(tree).includes('Stale failure'), 'stale rejection does not pollute ErrorNote')
  assert.equal(harness.alerts.length, 0, 'stale rejection does not trigger Alert')

  // Also verify no spurious Alert if user already navigated away after write2 succeeded.
  const write3 = deferred<unknown>()
  const write4 = deferred<unknown>()
  const nav2 = createNavigation()
  const harness2 = createHarness(botTeam(), (_name, body) => {
    if (body.name === 'Bad3') return write3.promise
    if (body.name === 'Bob2') return write4.promise
    return Promise.resolve({})
  })
  const props2 = { route: { params: { botId: 'b1' } }, navigation: nav2.navigation }
  let tree2 = harness2.render('BotEdit', props2)
  findInputByPlaceholder(tree2, 'Bob').props.onChangeText('Bad3')
  findInputByPlaceholder(tree2, 'Bob').props.onBlur()
  findInputByPlaceholder(tree2, 'Bob').props.onChangeText('Bob2')
  findInputByPlaceholder(tree2, 'Bob').props.onBlur()
  write4.resolve({})
  await flushMicrotasks()
  harness2.unmount()
  write3.reject(new Error('Stale after leave'))
  await flushMicrotasks()
  assert.equal(harness2.alerts.length, 0, 'stale rejection after unmount does not trigger Alert')
  harness.unmount()
})

test('optimistic duty-off toggle waits before unmount duty text save so a failed toggle does not send on:false', async () => {
  const toggleGate = deferred<unknown>()
  const calls: Array<{ name: string; body: Record<string, unknown> }> = []
  const nav = createNavigation()
  const initial = botTeam({ duty: { on: true, text: 'old' } })
  const harness = createHarness(initial, (name, body) => {
    calls.push({ name, body })
    const duty = body.duty as { on?: boolean; text?: string } | undefined
    if (duty && duty.on === false && duty.text === undefined) return toggleGate.promise
    return Promise.resolve({})
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // 1. Type unsaved draft 'new' in duty text field.
  findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.').props.onChangeText('new')

  // 2. Tap 'Finds its own work' switch off -> starts toggle write and optimistically unmounts Field.
  const dutySwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
  assert.ok(dutySwitch)
  dutySwitch.props.onPress()
  harness.setTeam(botTeam({ duty: { on: false, text: 'old' } }))
  tree = harness.render('BotEdit', props)
  await flushMicrotasks()

  // Unmount commit must NOT dispatch duty text save while toggle is still pending.
  assert.equal(calls.length, 1, 'only the toggle write is in flight before toggle settles')
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body)), { id: 'b1', duty: { on: false } })

  // 3. Toggle write fails (before rollback re-render even commits).
  toggleGate.reject(new Error('Toggle failed'))
  await flushMicrotasks()
  harness.setTeam(initial)
  tree = harness.render('BotEdit', props)

  // Unmount save must now run with on:true (preserving duty on host) and keep the toggle failure ErrorNote.
  assert.equal(calls.length, 2, 'unmount duty text save runs after toggle settles')
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].body)), { id: 'b1', duty: { text: 'new', on: true } })
  assert.ok(textContents(tree).includes('Toggle failed'), 'toggle failure ErrorNote is preserved')
  harness.unmount()
})

test('back-to-back duty toggles revert dutyOn to confirmed state rather than unconfirmed optimistic state', async () => {
  // 1. OFF -> toggle ON (fails) -> edit & blur -> toggle OFF (fails) -> must send on: false.
  {
    const toggleOnGate = deferred<unknown>()
    const toggleOffGate = deferred<unknown>()
    const calls: Array<{ name: string; body: Record<string, unknown> }> = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), (name, body) => {
      calls.push({ name, body })
      const duty = body.duty as { on?: boolean; text?: string } | undefined
      if (duty && duty.on === true && duty.text === undefined) return toggleOnGate.promise
      if (duty && duty.on === false && duty.text === undefined) return toggleOffGate.promise
      return Promise.resolve({})
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    const findSwitch = (node: ReturnType<typeof harness.render>) =>
      collectNodes(node).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))

    // Toggle ON -> optimistic state mounts duty text Field.
    findSwitch(tree)!.props.onPress()
    harness.setTeam(botTeam({ duty: { on: true, text: '' } }))
    tree = harness.render('BotEdit', props)

    // Type 'Check CI' and blur -> waits on toggleOnGate.
    const dutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
    dutyInput.props.onChangeText('Check CI')
    dutyInput.props.onBlur()

    // While toggle ON is still in flight, toggle back OFF.
    findSwitch(tree)!.props.onPress()
    harness.setTeam(botTeam())
    tree = harness.render('BotEdit', props)

    // Both toggles fail before React re-renders the rollback.
    toggleOnGate.reject(new Error('Toggle ON failed'))
    toggleOffGate.reject(new Error('Toggle OFF failed'))
    await flushMicrotasks()

    const textWrite = calls.find(c => (c.body.duty as { text?: string } | undefined)?.text === 'Check CI')
    assert.equal(textWrite, undefined, 'does not send duty text write when enabling duty failed and reverted to off')
    harness.unmount()
  }

  // 2. Symmetric: ON -> toggle OFF (fails) -> edit & unmount waits -> toggle ON (fails) -> must send on: true.
  {
    const toggleOffGate = deferred<unknown>()
    const toggleOnGate = deferred<unknown>()
    const calls: Array<{ name: string; body: Record<string, unknown> }> = []
    const nav = createNavigation()
    const initial = botTeam({ duty: { on: true, text: 'old' } })
    const harness = createHarness(initial, (name, body) => {
      calls.push({ name, body })
      const duty = body.duty as { on?: boolean; text?: string } | undefined
      if (duty && duty.on === false && duty.text === undefined) return toggleOffGate.promise
      if (duty && duty.on === true && duty.text === undefined) return toggleOnGate.promise
      return Promise.resolve({})
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    const findSwitch = (node: ReturnType<typeof harness.render>) =>
      collectNodes(node).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))

    // Edit duty text, then toggle OFF (optimistically unmounting Field, whose unmount commit waits).
    findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.').props.onChangeText('Keep ON')
    findSwitch(tree)!.props.onPress()
    harness.setTeam(botTeam({ duty: { on: false, text: 'old' } }))
    tree = harness.render('BotEdit', props)

    // While toggle OFF is still in flight, toggle back ON.
    findSwitch(tree)!.props.onPress()
    harness.setTeam(initial)
    tree = harness.render('BotEdit', props)

    // Both toggles fail.
    toggleOffGate.reject(new Error('Toggle OFF failed'))
    toggleOnGate.reject(new Error('Toggle ON failed'))
    await flushMicrotasks()

    const textWrite = calls.find(c => (c.body.duty as { text?: string } | undefined)?.text === 'Keep ON')
    assert.ok(textWrite, 'waiting duty text save runs after both toggles settle')
    assert.deepEqual(JSON.parse(JSON.stringify(textWrite.body)), { id: 'b1', duty: { text: 'Keep ON', on: true } })
    harness.unmount()
  }

  // 3. Partial failure: OFF -> toggle ON (succeeds) -> toggle OFF (fails) -> confirmed state is true, must send on: true.
  {
    const toggleOnGate = deferred<unknown>()
    const toggleOffGate = deferred<unknown>()
    const calls: Array<{ name: string; body: Record<string, unknown> }> = []
    const nav = createNavigation()
    const harness = createHarness(botTeam(), (name, body) => {
      calls.push({ name, body })
      const duty = body.duty as { on?: boolean; text?: string } | undefined
      if (duty && duty.on === true && duty.text === undefined) return toggleOnGate.promise
      if (duty && duty.on === false && duty.text === undefined) return toggleOffGate.promise
      return Promise.resolve({})
    })
    const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
    let tree = harness.render('BotEdit', props)

    const findSwitch = (node: ReturnType<typeof harness.render>) =>
      collectNodes(node).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))

    findSwitch(tree)!.props.onPress()
    harness.setTeam(botTeam({ duty: { on: true, text: '' } }))
    tree = harness.render('BotEdit', props)

    const dutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
    dutyInput.props.onChangeText('Stay ON')
    dutyInput.props.onBlur()

    findSwitch(tree)!.props.onPress()
    harness.setTeam(botTeam())
    tree = harness.render('BotEdit', props)

    toggleOnGate.resolve({})
    toggleOffGate.reject(new Error('Toggle OFF failed'))
    await flushMicrotasks()

    const textWrite = calls.find(c => (c.body.duty as { text?: string } | undefined)?.text === 'Stay ON')
    assert.ok(textWrite)
    assert.deepEqual(JSON.parse(JSON.stringify(textWrite.body)), { id: 'b1', duty: { text: 'Stay ON', on: true } })
    harness.unmount()
  }
})

test('BotEdit does not pop or send duty text with on:false when duty ON toggle fails during beforeRemove flush', async () => {
  const toggleGate = deferred<unknown>()
  const calls: Array<{ name: string; body: Record<string, unknown> }> = []
  const nav = createNavigation()
  const baseTeam = botTeam()
  let harness!: ReturnType<typeof createHarness>
  harness = createHarness(baseTeam, (name, body) => {
    calls.push({ name, body })
    const duty = body.duty as { on?: boolean; text?: string } | undefined
    if (duty && duty.on === true && duty.text === undefined) {
      harness.setTeam(optimistic(harness.getTeam() as any, name, body) as unknown as Record<string, unknown>)
      return toggleGate.promise
    }
    return Promise.resolve({})
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // 1. Toggle 'Finds its own work' ON -> optimistic update mounts 'What it takes care of' Field.
  const dutySwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
  assert.ok(dutySwitch)
  dutySwitch.props.onPress()
  tree = harness.render('BotEdit', props)

  // 2. Type duty text without blurring and press Back -> beforeRemove intercepts and awaits dutyTogglePending.
  const dutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
  dutyInput.props.onChangeText('Check CI daily')
  const firstBack = nav.navigation.goBack()
  assert.equal(firstBack.prevented, true)
  assert.equal(nav.isRemoved(), false)

  // 3. Toggle ON fails while BotEdit is focused; optimistic state rolls back and unmounts the Field.
  toggleGate.reject(new Error('Duty enable rejected'))
  harness.setTeam(baseTeam)
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  await flushMicrotasks()

  // BotEdit must stay on screen with ErrorNote visible and must NOT send duty: { text, on: false }.
  assert.equal(nav.isRemoved(), false, 'BotEdit must not pop and hide the toggle failure ErrorNote')
  assert.equal(nav.dispatched.length, 0)
  assert.equal(calls.length, 1, 'no duty:{text,on:false} write is sent when enabling duty failed')
  assert.ok(textContents(tree).includes('Duty enable rejected'), 'ErrorNote remains visible on BotEdit')

  // 4. Subsequent Back leaves cleanly since the unmounted field is no longer dirty.
  const secondBack = nav.navigation.goBack()
  assert.equal(secondBack.prevented, false)
  assert.equal(nav.isRemoved(), true)
  harness.unmount()
})

test('succeeding non-field write while a field is still failed restores the failed field ErrorNote and allows onRevert to clear it', async () => {
  const nav = createNavigation()
  const harness = createHarness(botTeam({ name: 'Alice', color: 'blue' }), async (_name, body) => {
    if (body.name === 'Taken') throw new Error('Name taken')
    if (body.color === 'red') throw new Error('Color failed')
    return {}
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // 1. Name field fails -> ErrorNote shows 'Name taken'.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Taken')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Name taken'))

  // 2. Non-field write (color 'red') fails -> ErrorNote shows 'Color failed'.
  const colorGrid = collectNodes(tree).filter(n => n.type === 'View' && typeof n.props.onLayout === 'function')
  for (const g of colorGrid) g.props.onLayout({ nativeEvent: { layout: { width: 324 } } })
  tree = harness.render('BotEdit', props)
  const redCell = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'radio' && n.props.accessibilityLabel === 'Red')
  const greenCell = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'radio' && n.props.accessibilityLabel === 'Green')
  assert.ok(redCell && greenCell)
  redCell.props.onPress()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(textContents(tree).includes('Color failed'))

  // 3. Retry color 'green' succeeds -> restores 'Name taken' instead of leaving stale 'Color failed'.
  greenCell.props.onPress()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(!textContents(tree).includes('Color failed'), 'stale non-field error must be cleared')
  assert.ok(textContents(tree).includes('Name taken'), 'remaining failed field error is restored')

  // 4. Revert Name back to 'Alice' -> onRevert / clearFieldError clears ErrorNote completely.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Alice')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', props)
  assert.ok(!textContents(tree).includes('Name taken'), 'reverting failed field clears restored field error')
  assert.ok(!textContents(tree).includes('Color failed'))
  harness.unmount()
})

test('canceled unlock on duty toggle does not trigger a second update-bot call from waiting duty text Field', async () => {
  const toggleGate = deferred<unknown>()
  const calls: Array<{ name: string; body: Record<string, unknown> }> = []
  const nav = createNavigation()
  const baseTeam = botTeam()
  let harness!: ReturnType<typeof createHarness>
  harness = createHarness(baseTeam, (name, body) => {
    calls.push({ name, body })
    const duty = body.duty as { on?: boolean; text?: string } | undefined
    if (duty && duty.on === true && duty.text === undefined) {
      harness.setTeam(optimistic(harness.getTeam() as any, name, body) as unknown as Record<string, unknown>)
      return toggleGate.promise
    }
    return Promise.resolve({})
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // 1. Toggle duty ON -> optimistic update mounts Field.
  const dutySwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
  assert.ok(dutySwitch)
  dutySwitch.props.onPress()
  tree = harness.render('BotEdit', props)

  // 2. Type text and press Back -> flush awaits dutyTogglePending.
  findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.').props.onChangeText('Check CI')
  const backRes = nav.navigation.goBack()
  assert.equal(backRes.prevented, true)

  // 3. Duty toggle rejects with unlock/canceled.
  toggleGate.reject(Object.assign(new Error('Unlock canceled'), { code: 'unlock/canceled' }))
  await flushMicrotasks()

  // Must NOT issue a second update-bot call (no second unlock prompt) and must not pop BotEdit.
  assert.equal(calls.length, 1, 'no second update-bot call after unlock/canceled on duty toggle')
  assert.equal(nav.isRemoved(), false)
  harness.unmount()
})

test('switching botId or roomId in place resets BotEdit duty toggle refs and scopes deletingId per entity', async () => {
  // 1. BotEdit: b1 has an in-flight duty toggle and in-flight delete; switching in place to b2 does not leak either.
  {
    const b1ToggleGate = deferred<unknown>()
    const b1DeleteGate = deferred<unknown>()
    const calls: Array<{ name: string; body: Record<string, unknown> }> = []
    const nav = createNavigation()
    const twoBotsTeam = {
      ...botTeam({ id: 'b1', name: 'Bot1', duty: { on: false, text: '' } }),
      bots: [
        { id: 'b1', name: 'Bot1', role: 'Helper', instructions: '', avatar: { shape: 'star' }, color: 'blue', duty: { on: false, text: '' } },
        { id: 'b2', name: 'Bot2', role: 'Ops', instructions: '', avatar: { shape: 'star' }, color: 'green', duty: { on: true, text: 'Old b2' } },
      ],
    }
    const harness = createHarness(twoBotsTeam, (name, body) => {
      calls.push({ name, body })
      if (name === 'update-bot' && body.id === 'b1' && (body.duty as { on?: boolean } | undefined)?.on === true) {
        return b1ToggleGate.promise
      }
      if (name === 'delete-bot' && body.id === 'b1') return b1DeleteGate.promise
      return Promise.resolve({})
    })
    let tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })

    // Start b1 duty toggle ON and b1 delete.
    const dutySwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
    assert.ok(dutySwitch)
    dutySwitch.props.onPress()
    const deleteRow = collectNodes(tree).find(n => n.type === 'Pressable' && textContents(n).includes('Delete Bot'))
    assert.ok(deleteRow)
    deleteRow.props.onPress()

    // Switch BotEdit in place to b2 while b1's toggle and delete are still pending.
    tree = harness.render('BotEdit', { route: { params: { botId: 'b2' } }, navigation: nav.navigation })

    // Edit b2's duty text and blur -> must save immediately with b2's duty.on === true without waiting on b1.
    const b2DutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
    b2DutyInput.props.onChangeText('New b2')
    b2DutyInput.props.onBlur()
    await flushMicrotasks()

    const b2Write = calls.find(c => c.name === 'update-bot' && c.body.id === 'b2')
    assert.ok(b2Write, 'b2 save must not be blocked by b1 deleting or b1 pending duty toggle')
    assert.deepEqual(JSON.parse(JSON.stringify(b2Write.body)), { id: 'b2', duty: { text: 'New b2', on: true } })

    // Resolve b1's stale toggle and delete -> must not affect b2.
    b1ToggleGate.reject(new Error('b1 toggle failed'))
    b1DeleteGate.resolve({})
    await flushMicrotasks()
    harness.unmount()
  }

  // 2. GroupSettings: r1 has an in-flight delete; switching in place to r2 does not block r2 edits.
  {
    const r1DeleteGate = deferred<unknown>()
    const calls: Array<{ name: string; body: Record<string, unknown> }> = []
    const nav = createNavigation()
    const twoRoomsTeam = {
      ...groupTeam(),
      rooms: [
        { id: 'r1', name: 'Room1', named: true, notice: 'n1', members: ['b1'], admin: 'b1', mode: 'admin' },
        { id: 'r2', name: 'Room2', named: true, notice: 'n2', members: ['b1'], admin: 'b1', mode: 'admin' },
      ],
    }
    const harness = createHarness(twoRoomsTeam, (name, body) => {
      calls.push({ name, body })
      if (name === 'delete-room' && body.id === 'r1') return r1DeleteGate.promise
      return Promise.resolve({})
    })
    let tree = harness.render('GroupSettings', { route: { params: { roomId: 'r1' } }, navigation: nav.navigation })
    const deleteRow = collectNodes(tree).find(n => n.type === 'Pressable' && textContents(n).includes('Delete group'))
    assert.ok(deleteRow)
    deleteRow.props.onPress()

    // Switch GroupSettings in place to r2 while r1 delete is in flight.
    tree = harness.render('GroupSettings', { route: { params: { roomId: 'r2' } }, navigation: nav.navigation })
    findInputByPlaceholder(tree, 'Name after members').props.onChangeText('Room2 Updated')
    findInputByPlaceholder(tree, 'Name after members').props.onBlur()
    await flushMicrotasks()

    const r2Write = calls.find(c => c.name === 'update-room' && c.body.id === 'r2')
    assert.ok(r2Write, 'r2 save must not be blocked by r1 delete')
    assert.deepEqual(JSON.parse(JSON.stringify(r2Write.body)), { id: 'r2', name: 'Room2 Updated' })

    r1DeleteGate.resolve({})
    await flushMicrotasks()
    harness.unmount()
  }
})

test('unfocused POP_TO replay is invalidated if focus or route state changes while flushing, but still replays when unchanged', async () => {
  // 1. Intervening focus -> blur transition (e.g. user leaves Folder, returns to BotEdit, opens Settings) invalidates stale POP_TO.
  {
    const saveGate = deferred<unknown>()
    const nav = createNavigation()
    nav.setRoutes(['Chat-1', 'BotEdit-1', 'Folder-1'])
    nav.setFocused(false)
    const harness = createHarness(botTeam(), () => saveGate.promise)
    const props = { route: { key: 'BotEdit-1', params: { botId: 'b1' } }, navigation: nav.navigation }
    const tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
    const res = nav.navigation.popToChat()
    assert.equal(res.prevented, true)

    // While flush is in flight, user returns to BotEdit and opens Settings.
    nav.setRoutes(['Chat-1', 'BotEdit-1'])
    nav.setFocused(true)
    nav.setRoutes(['Chat-1', 'BotEdit-1', 'Settings-1'])
    nav.setFocused(false)

    saveGate.resolve({})
    await flushMicrotasks()

    assert.equal(nav.dispatched.length, 0, 'stale POP_TO must not replay after intervening navigation')
    assert.equal(nav.isRemoved(), false)
    harness.unmount()
  }

  // 2. Intervening route push on top of Folder (BotEdit stays unfocused) also invalidates stale POP_TO.
  {
    const saveGate = deferred<unknown>()
    const nav = createNavigation()
    nav.setRoutes(['Chat-1', 'BotEdit-1', 'Folder-1'])
    nav.setFocused(false)
    const harness = createHarness(botTeam(), () => saveGate.promise)
    const props = { route: { key: 'BotEdit-1', params: { botId: 'b1' } }, navigation: nav.navigation }
    const tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
    const res = nav.navigation.popToChat()
    assert.equal(res.prevented, true)

    // Route state changes while BotEdit stays unfocused.
    nav.setRoutes(['Chat-1', 'BotEdit-1', 'Folder-1', 'Settings-1'])

    saveGate.resolve({})
    await flushMicrotasks()

    assert.equal(nav.dispatched.length, 0, 'stale POP_TO must not replay after route state changed')
    assert.equal(nav.isRemoved(), false)
    harness.unmount()
  }

  // 3. No navigation transition while flushing -> unfocused POP_TO still replays normally.
  {
    const saveGate = deferred<unknown>()
    const nav = createNavigation()
    nav.setRoutes(['Chat-1', 'BotEdit-1', 'Folder-1'])
    nav.setFocused(false)
    const harness = createHarness(botTeam(), () => saveGate.promise)
    const props = { route: { key: 'BotEdit-1', params: { botId: 'b1' } }, navigation: nav.navigation }
    const tree = harness.render('BotEdit', props)

    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
    const res = nav.navigation.popToChat()
    assert.equal(res.prevented, true)

    saveGate.resolve({})
    await flushMicrotasks()

    assert.equal(nav.dispatched.length, 1, 'unfocused POP_TO replays when navigation state did not change')
    assert.equal(nav.isRemoved(), true)
    harness.unmount()
  }
})

test('BotEdit unmount flush does not send b1 duty text with b2 dutyOn flag on in-place entity switch', async () => {
  // 1. b1 duty ON with dirty duty text -> switch in place to b2 (duty OFF): b1 must not be written with on:false.
  {
    const calls: Array<{ name: string; body: Record<string, unknown> }> = []
    const nav = createNavigation()
    const twoBotsTeam = {
      ...botTeam(),
      bots: [
        { id: 'b1', name: 'Bot1', role: 'Helper', instructions: '', avatar: { shape: 'star' }, color: 'blue', duty: { on: true, text: 'Old b1' } },
        { id: 'b2', name: 'Bot2', role: 'Ops', instructions: '', avatar: { shape: 'star' }, color: 'green', duty: { on: false, text: '' } },
      ],
    }
    const harness = createHarness(twoBotsTeam, (name, body) => {
      calls.push({ name, body })
      return Promise.resolve({})
    })
    const tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })

    const b1DutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
    b1DutyInput.props.onChangeText('New duty for b1')

    // Switch in place to b2 without blurring b1's duty text Field.
    harness.render('BotEdit', { route: { params: { botId: 'b2' } }, navigation: nav.navigation })
    await flushMicrotasks()

    const b1Writes = calls.filter(c => c.name === 'update-bot' && c.body.id === 'b1')
    assert.equal(b1Writes.length, 0, 'unmount flush after entity switch must not read b2 dutyOn and corrupt b1 duty.on')
    harness.unmount()
  }

  // 2. Inverse: b1 has pending OFF toggle with dirty duty text -> switch in place to b2 (duty ON): b1 must not be written with on:true.
  {
    const b1OffGate = deferred<unknown>()
    const calls: Array<{ name: string; body: Record<string, unknown> }> = []
    const nav = createNavigation()
    const twoBotsTeam = {
      ...botTeam(),
      bots: [
        { id: 'b1', name: 'Bot1', role: 'Helper', instructions: '', avatar: { shape: 'star' }, color: 'blue', duty: { on: true, text: 'Old b1' } },
        { id: 'b2', name: 'Bot2', role: 'Ops', instructions: '', avatar: { shape: 'star' }, color: 'green', duty: { on: true, text: 'Old b2' } },
      ],
    }
    const harness = createHarness(twoBotsTeam, (name, body) => {
      calls.push({ name, body })
      if (name === 'update-bot' && body.id === 'b1' && (body.duty as { on?: boolean; text?: string } | undefined)?.on === false) {
        return b1OffGate.promise
      }
      return Promise.resolve({})
    })
    const tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })

    const b1DutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
    b1DutyInput.props.onChangeText('Pending off text')
    const dutySwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
    assert.ok(dutySwitch)
    dutySwitch.props.onPress()

    // Switch in place to b2 (duty ON) while b1's OFF toggle is still pending.
    harness.render('BotEdit', { route: { params: { botId: 'b2' } }, navigation: nav.navigation })
    await flushMicrotasks()

    const b1DutyTextWrites = calls.filter(c => c.name === 'update-bot' && c.body.id === 'b1' && (c.body.duty as { text?: string } | undefined)?.text !== undefined)
    assert.equal(b1DutyTextWrites.length, 0, 'unmount flush after entity switch must not send b1 duty text with b2 duty.on === true')
    b1OffGate.resolve({})
    await flushMicrotasks()
    harness.unmount()
  }
})

test('useWrite error state does not leak across in-place entity switches and routes old in-flight failures to Alert', async () => {
  // 1. BotEdit: b1 has an active error and an in-flight Role write that fails after switching to b2.
  {
    const roleGate = deferred<unknown>()
    const nav = createNavigation()
    const twoBotsTeam = {
      ...botTeam(),
      bots: [
        { id: 'b1', name: 'Bot1', role: 'Helper', instructions: '', avatar: { shape: 'star' }, color: 'blue' },
        { id: 'b2', name: 'Bot2', role: 'Ops', instructions: '', avatar: { shape: 'star' }, color: 'green' },
      ],
    }
    const harness = createHarness(twoBotsTeam, (name, body) => {
      if (name === 'update-bot' && body.id === 'b1' && body.name === 'BadName') return Promise.reject(new Error('b1 name error'))
      if (name === 'update-bot' && body.id === 'b1' && body.role === 'Unsaved role') return roleGate.promise
      return Promise.resolve({})
    })
    let tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })

    // Trigger b1 write error.
    findInputByPlaceholder(tree, 'Bob').props.onChangeText('BadName')
    findInputByPlaceholder(tree, 'Bob').props.onBlur()
    await flushMicrotasks()
    tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })
    assert.ok(textContents(tree).includes('b1 name error'))

    // Start b1 Role save, then switch in place to b2 before it settles.
    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Unsaved role')
    findInputByPlaceholder(tree, 'Research, admin…').props.onBlur()
    tree = harness.render('BotEdit', { route: { params: { botId: 'b2' } }, navigation: nav.navigation })
    assert.equal(textContents(tree).includes('b1 name error'), false, 'b1 error must not leak into b2 ErrorNote')

    roleGate.reject(new Error('b1 inflight role error'))
    await flushMicrotasks()
    tree = harness.render('BotEdit', { route: { params: { botId: 'b2' } }, navigation: nav.navigation })
    assert.equal(textContents(tree).includes('b1 inflight role error'), false, 'b1 in-flight failure must not populate b2 ErrorNote')
    assert.deepEqual(harness.alerts, [['Not saved', 'b1 inflight role error']], 'b1 in-flight failure routes to Alert instead of b2 ErrorNote')
    harness.unmount()
  }

  // 2. GroupSettings: r1 has an active error and an in-flight Notice write that fails after switching to r2.
  {
    const noticeGate = deferred<unknown>()
    const nav = createNavigation()
    const twoRoomsTeam = {
      ...groupTeam(),
      rooms: [
        { id: 'r1', name: 'Room1', named: true, notice: 'n1', members: ['b1'], admin: 'b1', mode: 'admin' },
        { id: 'r2', name: 'Room2', named: true, notice: 'n2', members: ['b1'], admin: 'b1', mode: 'admin' },
      ],
    }
    const harness = createHarness(twoRoomsTeam, (name, body) => {
      if (name === 'update-room' && body.id === 'r1' && body.name === 'BadRoom') return Promise.reject(new Error('r1 name error'))
      if (name === 'update-room' && body.id === 'r1' && body.notice === 'Unsaved notice') return noticeGate.promise
      return Promise.resolve({})
    })
    let tree = harness.render('GroupSettings', { route: { params: { roomId: 'r1' } }, navigation: nav.navigation })

    findInputByPlaceholder(tree, 'Name after members').props.onChangeText('BadRoom')
    findInputByPlaceholder(tree, 'Name after members').props.onBlur()
    await flushMicrotasks()
    tree = harness.render('GroupSettings', { route: { params: { roomId: 'r1' } }, navigation: nav.navigation })
    assert.ok(textContents(tree).includes('r1 name error'))

    findInputByPlaceholder(tree, 'Shared instructions every member reads before speaking…').props.onChangeText('Unsaved notice')
    findInputByPlaceholder(tree, 'Shared instructions every member reads before speaking…').props.onBlur()
    tree = harness.render('GroupSettings', { route: { params: { roomId: 'r2' } }, navigation: nav.navigation })
    assert.equal(textContents(tree).includes('r1 name error'), false, 'r1 error must not leak into r2 ErrorNote')

    noticeGate.reject(new Error('r1 inflight notice error'))
    await flushMicrotasks()
    tree = harness.render('GroupSettings', { route: { params: { roomId: 'r2' } }, navigation: nav.navigation })
    assert.equal(textContents(tree).includes('r1 inflight notice error'), false, 'r1 in-flight failure must not populate r2 ErrorNote')
    assert.deepEqual(harness.alerts, [['Not saved', 'r1 inflight notice error']], 'r1 in-flight failure routes to Alert instead of r2 ErrorNote')
    harness.unmount()
  }
})

test('saving an unrelated Field clears an active non-field ErrorNote and resets lastFail', async () => {
  const nav = createNavigation()
  let teamState = botTeam({ duty: { on: true, text: 'Old duty' } })
  const harness = createHarness(teamState, (name, body) => {
    if (name === 'update-bot' && body.private !== undefined) return Promise.reject(new Error('Private failed'))
    if (name === 'update-bot' && body.name === 'Alice2') {
      teamState = botTeam({ name: 'Alice2', duty: { on: true, text: 'Old duty' } })
      harness.setTeam(teamState)
    }
    return Promise.resolve({})
  })
  let tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })

  // Trigger a non-field write failure (Private switch).
  const privateSwitch = collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Private'))
  assert.ok(privateSwitch)
  privateSwitch.props.onPress()
  await flushMicrotasks()
  tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })
  assert.ok(textContents(tree).includes('Private failed'))

  // Save an unrelated Field (Name) successfully -> ErrorNote clears and lastFail is reset.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Alice2')
  findInputByPlaceholder(tree, 'Bob').props.onBlur()
  await flushMicrotasks()
  tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })
  assert.equal(textContents(tree).includes('Private failed'), false, 'ErrorNote should clear when unrelated Field saves')
  harness.unmount()
})

test('canceled unlock on an earlier duty toggle does not drop duty text after a later toggle succeeds', async () => {
  const toggle1Gate = deferred<unknown>()
  const toggle2Gate = deferred<unknown>()
  const calls: Array<{ name: string; body: Record<string, unknown> }> = []
  const nav = createNavigation()
  let teamState = botTeam({ duty: { on: false, text: '' } })
  const harness = createHarness(teamState, (name, body) => {
    calls.push({ name, body })
    const duty = body.duty as { on?: boolean; text?: string } | undefined
    if (name === 'update-bot' && duty?.on === true && duty.text === undefined) {
      teamState = botTeam({ duty: { on: true, text: '' } })
      harness.setTeam(teamState)
      return toggle1Gate.promise
    }
    if (name === 'update-bot' && duty?.on === false && duty.text === undefined) {
      teamState = botTeam({ duty: { on: false, text: '' } })
      harness.setTeam(teamState)
      return toggle2Gate.promise
    }
    return Promise.resolve({})
  })
  let tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })

  // 1. Toggle ON (gen=1, pending1) -> duty text Field mounts optimistically.
  const dutySwitch = () => collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
  dutySwitch()!.props.onPress()
  tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })

  // 2. Type duty text without blurring, then toggle OFF (gen=2, pending2) while pending1 is in flight.
  const dutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
  dutyInput.props.onChangeText('Check nightly builds')
  dutySwitch()!.props.onPress()
  // Re-render unmounts duty text Field -> unmount commit awaits both pending toggles.
  tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })

  // 3. Earlier toggle (gen=1) cancels unlock, newer toggle (gen=2) succeeds.
  toggle1Gate.reject(Object.assign(new Error('Unlock canceled'), { code: 'unlock/canceled' }))
  toggle2Gate.resolve({})
  await flushMicrotasks()

  const textWrites = calls.filter(c => c.name === 'update-bot' && (c.body.duty as { text?: string } | undefined)?.text === 'Check nightly builds')
  assert.equal(textWrites.length, 1, 'duty text must still be saved when the latest toggle succeeded')
  assert.deepEqual(JSON.parse(JSON.stringify(textWrites[0].body)), { id: 'b1', duty: { text: 'Check nightly builds', on: false } })
  harness.unmount()
})

test('second Field edited during an in-flight beforeRemove flush is flushed on the second back event', async () => {
  const roleGate = deferred<unknown>()
  const nameGate = deferred<unknown>()
  const calls: Array<{ name: string; body: Record<string, unknown> }> = []
  const nav = createNavigation()
  const harness = createHarness(botTeam(), (name, body) => {
    calls.push({ name, body })
    if (name === 'update-bot' && body.role === 'Ops') return roleGate.promise
    if (name === 'update-bot' && body.name === 'Alice2') return nameGate.promise
    return Promise.resolve({})
  })
  const props = { route: { key: 'BotEdit-1', params: { botId: 'b1' } }, navigation: nav.navigation }
  const tree = harness.render('BotEdit', props)

  // 1. Edit Field A (Label) and tap Back #1 -> starts flushing Label.
  findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Ops')
  const back1 = nav.navigation.goBack()
  assert.equal(back1.prevented, true)
  assert.equal(calls.length, 1)

  // 2. While Label is still in flight, edit Field B (Name) and tap Back #2.
  findInputByPlaceholder(tree, 'Bob').props.onChangeText('Alice2')
  const back2 = nav.navigation.goBack()
  assert.equal(back2.prevented, true)

  // 3. Field A resolves -> Field B is automatically flushed next without needing a third Back.
  roleGate.resolve({})
  await flushMicrotasks()
  assert.equal(calls.length, 2, 'Field B must be flushed automatically after Field A settles')
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].body)), { id: 'b1', name: 'Alice2' })
  assert.equal(nav.isRemoved(), false, 'must wait for Field B flush before leaving')

  // 4. Field B resolves -> leaves cleanly.
  nameGate.resolve({})
  await flushMicrotasks()
  assert.equal(nav.dispatched.length, 1)
  assert.equal(nav.isRemoved(), true)
  harness.unmount()
})

test('delete-bot and delete-room still openChat when feed or poll removes entity before RPC reply', async () => {
  // 1. BotEdit: feed removes b1 from team before delete-bot RPC resolves -> still navigates to Chat.
  {
    const deleteGate = deferred<unknown>()
    const nav = createNavigation()
    const harness = createHarness(botTeam(), (name) => {
      if (name === 'delete-bot') return deleteGate.promise
      return Promise.resolve({})
    })
    const props = { route: { key: 'BotEdit-1', params: { botId: 'b1' } }, navigation: nav.navigation }
    const tree = harness.render('BotEdit', props)

    const deleteRow = collectNodes(tree).find(n => n.type === 'Pressable' && textContents(n).includes('Delete Bot'))
    assert.ok(deleteRow)
    deleteRow.props.onPress()

    // Simulate revision feed / poll removing b1 from team ahead of RPC reply.
    harness.setTeam({ ...botTeam(), bots: [] })
    harness.render('BotEdit', props)

    deleteGate.resolve({})
    await flushMicrotasks()

    assert.equal(nav.dispatched.length, 1, 'delete-bot must still invoke openChat after b1 disappears from team')
    assert.equal(nav.isRemoved(), true)
    harness.unmount()
  }

  // 2. GroupSettings: feed removes r1 from team before delete-room RPC resolves -> still navigates to Chat.
  {
    const deleteGate = deferred<unknown>()
    const nav = createNavigation()
    const harness = createHarness(groupTeam(), (name) => {
      if (name === 'delete-room') return deleteGate.promise
      return Promise.resolve({})
    })
    const props = { route: { key: 'GroupSettings-1', params: { roomId: 'r1' } }, navigation: nav.navigation }
    const tree = harness.render('GroupSettings', props)

    const deleteRow = collectNodes(tree).find(n => n.type === 'Pressable' && textContents(n).includes('Delete group'))
    assert.ok(deleteRow)
    deleteRow.props.onPress()

    // Simulate revision feed / poll removing r1 from team ahead of RPC reply.
    harness.setTeam({ ...groupTeam(), rooms: [] })
    harness.render('GroupSettings', props)

    deleteGate.resolve({})
    await flushMicrotasks()

    assert.equal(nav.dispatched.length, 1, 'delete-room must still invoke openChat after r1 disappears from team')
    assert.equal(nav.isRemoved(), true)
    harness.unmount()
  }

  // 3. In-place route switch from b1 to b2 while delete-bot is in flight -> must NOT pop b2.
  {
    const deleteGate = deferred<unknown>()
    const nav = createNavigation()
    const twoBotsTeam = {
      ...botTeam(),
      bots: [
        { id: 'b1', name: 'Bot1', role: 'Helper', instructions: '', avatar: { shape: 'star' }, color: 'blue' },
        { id: 'b2', name: 'Bot2', role: 'Ops', instructions: '', avatar: { shape: 'star' }, color: 'green' },
      ],
    }
    const harness = createHarness(twoBotsTeam, (name) => {
      if (name === 'delete-bot') return deleteGate.promise
      return Promise.resolve({})
    })
    const tree = harness.render('BotEdit', { route: { key: 'BotEdit-1', params: { botId: 'b1' } }, navigation: nav.navigation })

    const deleteRow = collectNodes(tree).find(n => n.type === 'Pressable' && textContents(n).includes('Delete Bot'))
    assert.ok(deleteRow)
    deleteRow.props.onPress()

    // Route switches in place to b2 while b1 is deleted.
    harness.setTeam({ ...twoBotsTeam, bots: [twoBotsTeam.bots[1]] })
    harness.render('BotEdit', { route: { key: 'BotEdit-1', params: { botId: 'b2' } }, navigation: nav.navigation })

    deleteGate.resolve({})
    await flushMicrotasks()

    assert.equal(nav.dispatched.length, 0, 'delete-bot must not navigate away after route switched to b2')
    assert.equal(nav.isRemoved(), false)
    harness.unmount()
  }
})

test('BotEdit invalidates stale duty toggles across transient missing-bot reload (A -> undefined -> A)', async () => {
  const pending1 = deferred<unknown>()
  const pending2 = deferred<unknown>()
  let toggleCount = 0
  const calls: Array<{ name: string; body: Record<string, unknown> }> = []
  const nav = createNavigation()
  let teamState = botTeam({ duty: { on: false, text: '' } })
  const harness = createHarness(teamState, (name, body) => {
    calls.push({ name, body })
    const duty = body.duty as { on?: boolean; text?: string } | undefined
    if (name === 'update-bot' && duty?.text === undefined && duty?.on !== undefined) {
      toggleCount += 1
      if (toggleCount === 1) return pending1.promise
      if (toggleCount === 2) {
        teamState = botTeam({ duty: { on: true, text: '' } })
        harness.setTeam(teamState)
        return pending2.promise
      }
    }
    return Promise.resolve({})
  })
  const props = { route: { params: { botId: 'b1' } }, navigation: nav.navigation }
  let tree = harness.render('BotEdit', props)

  // 1. Flip switch ON (epoch 0, gen 1, pending1 in flight).
  const dutySwitch = () => collectNodes(tree).find(n => n.type === 'Pressable' && n.props.accessibilityRole === 'switch' && textContents(n).includes('Finds its own work'))
  dutySwitch()!.props.onPress()

  // 2. Transient missing-bot reload (b1 -> undefined -> b1) with duty still off.
  harness.setTeam({ ...teamState, bots: [] })
  harness.render('BotEdit', props)
  harness.setTeam(botTeam({ duty: { on: false, text: '' } }))
  tree = harness.render('BotEdit', props)

  // 3. User flips switch ON again (epoch 2, gen 2, pending2 in flight) and types duty text.
  dutySwitch()!.props.onPress()
  tree = harness.render('BotEdit', props)
  const dutyInput = findInputByPlaceholder(tree, 'What should it take care of? Leave this empty and it asks you.')
  dutyInput.props.onChangeText('Check builds')
  dutyInput.props.onBlur()

  // 4. Stale pending1 resolves BEFORE pending2; it must NOT advance dutyToggleConfirmedGen or block pending2.
  pending1.resolve({})
  await flushMicrotasks()
  pending2.resolve({})
  await flushMicrotasks()

  const textWrites = calls.filter(c => c.name === 'update-bot' && (c.body.duty as { text?: string } | undefined)?.text === 'Check builds')
  assert.equal(textWrites.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(textWrites[0].body)), { id: 'b1', duty: { text: 'Check builds', on: true } })
  harness.unmount()
})

test('BotEdit.saveField and GroupSettings.updateField skip unmount writes when entity A is removed while switching to entity B', async () => {
  // 1. BotEdit: b1 removed from team in same render as switching to b2 -> unmounting b1 Field must not call update-bot or Alert.
  {
    const calls: Array<{ name: string; body: Record<string, unknown> }> = []
    const nav = createNavigation()
    const twoBotsTeam = {
      ...botTeam(),
      bots: [
        { id: 'b1', name: 'Bot1', role: 'Helper', instructions: '', avatar: { shape: 'star' }, color: 'blue' },
        { id: 'b2', name: 'Bot2', role: 'Ops', instructions: '', avatar: { shape: 'star' }, color: 'green' },
      ],
    }
    const harness = createHarness(twoBotsTeam, (name, body) => {
      calls.push({ name, body })
      if (name === 'update-bot' && body.id === 'b1') return Promise.reject(new Error('Unknown Bot'))
      return Promise.resolve({})
    })
    const tree = harness.render('BotEdit', { route: { params: { botId: 'b1' } }, navigation: nav.navigation })

    findInputByPlaceholder(tree, 'Research, admin…').props.onChangeText('Unsaved role')

    // Simultaneously remove b1 from team and switch route.params.botId to b2.
    harness.setTeam({ ...twoBotsTeam, bots: [twoBotsTeam.bots[1]] })
    harness.render('BotEdit', { route: { params: { botId: 'b2' } }, navigation: nav.navigation })
    await flushMicrotasks()

    assert.equal(calls.length, 0, 'unmounting deleted b1 Field must not issue update-bot after switching to b2')
    assert.deepEqual(harness.alerts, [], 'must not show spurious Not saved Alert')
    harness.unmount()
  }

  // 2. GroupSettings: r1 removed from team in same render as switching to r2 -> unmounting r1 Field must not call update-room or Alert.
  {
    const calls: Array<{ name: string; body: Record<string, unknown> }> = []
    const nav = createNavigation()
    const twoRoomsTeam = {
      ...groupTeam(),
      rooms: [
        { id: 'r1', name: 'Room1', named: true, notice: 'n1', members: ['b1'], admin: 'b1', mode: 'admin' },
        { id: 'r2', name: 'Room2', named: true, notice: 'n2', members: ['b1'], admin: 'b1', mode: 'admin' },
      ],
    }
    const harness = createHarness(twoRoomsTeam, (name, body) => {
      calls.push({ name, body })
      if (name === 'update-room' && body.id === 'r1') return Promise.reject(new Error('Unknown group chat'))
      return Promise.resolve({})
    })
    const tree = harness.render('GroupSettings', { route: { params: { roomId: 'r1' } }, navigation: nav.navigation })

    findInputByPlaceholder(tree, 'Shared instructions every member reads before speaking…').props.onChangeText('Unsaved notice')

    // Simultaneously remove r1 from team and switch route.params.roomId to r2.
    harness.setTeam({ ...twoRoomsTeam, rooms: [twoRoomsTeam.rooms[1]] })
    harness.render('GroupSettings', { route: { params: { roomId: 'r2' } }, navigation: nav.navigation })
    await flushMicrotasks()

    assert.equal(calls.length, 0, 'unmounting deleted r1 Field must not issue update-room after switching to r2')
    assert.deepEqual(harness.alerts, [], 'must not show spurious Not saved Alert')
    harness.unmount()
  }
})



