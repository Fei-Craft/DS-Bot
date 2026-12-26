import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { roomTitle } from '../ui/phrases.ts'

type ElementNode = { type: unknown; props: Record<string, any> }
type RenderedNode = { type: unknown; props: Record<string, any>; children: unknown[] }

const source = ts.transpileModule(readFileSync(new URL('../screens/manage.tsx', import.meta.url), 'utf8'), {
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
  const dispatched: unknown[] = []
  let removed = false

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
    addListener: (name: string, listener: BeforeRemoveListener) => {
      if (name === 'beforeRemove') listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    goBack: () => emitBeforeRemove({ type: 'GO_BACK', source: 'back-row' }),
    hardwareBack: () => emitBeforeRemove({ type: 'GO_BACK', source: 'hardware' }),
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
  }
}

function createHarness(
  team: Record<string, unknown>,
  call: (name: string, body: Record<string, unknown>) => Promise<unknown> = async () => ({}),
) {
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

  const jsx = (type: unknown, props: Record<string, any>) => ({ type, props })
  const modules: Record<string, unknown> = {
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    react: {
      Fragment: 'Fragment',
      Children: {
        toArray: (children: unknown): unknown[] => (Array.isArray(children) ? children.flat() : children === undefined || children === null ? [] : [children]),
      },
      useCallback: (fn: unknown) => fn,
      useMemo: (fn: () => unknown) => fn(),
      useContext: () => ({}),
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
    '../nav/sheet.tsx': { confirmDanger: () => {}, Sheet: 'Sheet', SheetHeader: 'SheetHeader', useInSheet: () => false },
    '../team/context.tsx': { useTeam: () => ({ team, call }) },
    '../ui/tokens.ts': { useTheme: () => ({ p: {}, dark: false }), type: {}, radius: {}, shadow: () => ({}), inkColor: () => '#000' },
    '../ui/avatar/LiveMark.tsx': { MarksShown: { Provider: 'marks-provider' } },
    '../team/mark-state.ts': { botMarkState: () => undefined, isTopBlockInView: () => true },
    '../ui/i18n.ts': { t: (value: string) => value },
    '../ui/phrases.ts': { roomTitle },
    '../ui/icons.tsx': { CheckIcon: 'CheckIcon', ChevronLeftIcon: 'ChevronLeftIcon', ChevronRightIcon: 'ChevronRightIcon', GearIcon: 'GearIcon' },
    '../ui/marks.tsx': { Avatar: 'Avatar', COLOR_PAINT: {}, RoomAvatar: 'RoomAvatar' },
    '../../../ds-bot/src/shared/characters.js': { lookOf: () => ({ shape: 'star', color: 'blue' }), PICKER_SHAPES: ['star'] },
    '../../../ds-bot/src/shared/browser-endpoints.js': { canCallEndpoint: () => true },
    '../team/capabilities.ts': { capabilityStatusText: () => '' },
    './model-menu.tsx': { ModelMenu: 'ModelMenu', ModelPicker: 'ModelPicker' },
    '../team/model-picker.ts': { isLocalRoute: () => false },
  }

  const exports: Record<string, any> = {}
  runInNewContext(source, { exports, require: (name: string) => modules[name] ?? {} })

  const expand = (node: unknown, path: string): unknown => {
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}.${i}`))
    if (!node || typeof node !== 'object' || !('type' in node)) return node
    const element = node as ElementNode
    if (typeof element.type === 'function') {
      const prevSlot = activeSlot
      const prevHook = hookCursor
      const prevEffect = effectCursor
      activeSlot = getSlot(`${path}:${element.type.name || 'anon'}`)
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
      return expand(rendered, `${path}>`)
    }
    const rawChildren = element.props?.children
    const childList = Array.isArray(rawChildren) ? rawChildren : rawChildren === undefined ? [] : [rawChildren]
    return {
      type: element.type,
      props: element.props,
      children: childList.map((child, i) => expand(child, `${path}.${i}`)),
    } satisfies RenderedNode
  }

  const render = (name: string, props: unknown): RenderedNode => {
    const tree = expand({ type: exports[name], props }, name) as RenderedNode
    for (const effect of pendingEffects.splice(0)) effect()
    return tree
  }

  const unmount = () => {
    for (const slot of slots.values()) {
      for (const eff of slot.effects) eff?.cleanup?.()
    }
    slots.clear()
  }

  return { render, unmount }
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
  findInputByPlaceholder(botTree, 'What this Bot is responsible for…').props.onBlur()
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
  findInputByPlaceholder(botTree, 'What this Bot is responsible for…').props.onChangeText('   ')
  findInputByPlaceholder(botTree, 'What this Bot is responsible for…').props.onBlur()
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

test('GroupSettings read-only host returns false from update without writing and does not trap back', async () => {
  const writes: unknown[] = []
  const team: Record<string, unknown> = groupTeam()
  const nav = createNavigation()
  const harness = createHarness(team, async (name, body) => { writes.push([name, body]); return {} })
  const props = { route: { params: { roomId: 'r1' } }, navigation: nav.navigation }
  let tree = harness.render('GroupSettings', props)

  findInputByPlaceholder(tree, 'Name after members').props.onChangeText('New Name')
  // Host turns read-only before back flush.
  team.readOnly = 'Opened in another window'
  tree = harness.render('GroupSettings', props)

  findBackButton(tree).props.onPress()
  await flushMicrotasks()
  assert.deepEqual(writes, [])
  assert.equal(nav.isRemoved(), false)

  // Second back leaves cleanly.
  findBackButton(tree).props.onPress()
  await flushMicrotasks()
  assert.equal(nav.isRemoved(), true)
  harness.unmount()
})
