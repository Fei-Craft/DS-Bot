import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { canCallEndpoint } from '../../../ds-bot/src/shared/browser-endpoints.js'
import { INBOX_SECTIONS, inboxTag } from '../../../ds-bot/src/shared/inbox-text.js'
import { isComputerHandoff } from '../../../ds-bot/src/shared/mark-states.js'
import type { Bot, TeamState } from '../connection.ts'
import * as pendingNav from '../nav/pending.ts'
import { clearDrafts, keepDrafts } from './chat/draft-state.ts'

type Node = { type: unknown; props: Record<string, any>; key?: string | number | null }

interface ComponentInstance {
  type: unknown
  states: unknown[]
  memos: { deps?: unknown[]; value: unknown }[]
  effects: { deps?: unknown[]; cleanup?: () => void }[]
}

const needsYouSource = ts.transpileModule(readFileSync(new URL('./NeedsYou.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText

const pendingCardsSource = ts.transpileModule(readFileSync(new URL('./chat/pending-cards.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText

const palette = {
  main: '#fff',
  card: '#fff',
  line: '#ddd',
  line2: '#ccc',
  hover: '#eee',
  active: '#e0e0e0',
  ink: '#111',
  ink2: '#555',
  ink3: '#888',
  accent: '#0066ff',
  accentInk: '#fff',
  danger: '#cc2222',
  star: '#cc8800',
  green: '#228822',
}

function createRenderer() {
  const instances = new Map<string, ComponentInstance>()
  let activeInstance: ComponentInstance | null = null
  let stateCursor = 0
  let memoCursor = 0
  let effectCursor = 0
  const jsx = (type: unknown, props: Node['props'], key?: string | number | null): Node => ({
    type,
    props: props ?? {},
    key: key ?? props?.key ?? null,
  })
  const unmountInstance = (id: string, inst: ComponentInstance) => {
    for (const entry of inst.effects.splice(0)) entry.cleanup?.()
    instances.delete(id)
  }
  const react = {
    Fragment: 'Fragment',
    useState: (initial: unknown) => {
      const inst = activeInstance!
      const index = stateCursor++
      if (!(index in inst.states)) inst.states[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
      return [
        inst.states[index],
        (next: unknown) => {
          inst.states[index] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(inst.states[index]) : next
        },
      ]
    },
    useRef: (initial: unknown) => {
      const inst = activeInstance!
      const index = stateCursor++
      if (!(index in inst.states)) inst.states[index] = { current: initial }
      return inst.states[index]
    },
    useMemo: (fn: () => unknown, deps?: unknown[]) => {
      const inst = activeInstance!
      const index = memoCursor++
      const prev = inst.memos[index]
      const changed = !prev || !deps || !prev.deps
        || deps.length !== prev.deps.length
        || deps.some((value, i) => !Object.is(value, prev.deps![i]))
      if (changed) {
        const value = fn()
        inst.memos[index] = { deps, value }
        return value
      }
      return prev.value
    },
    useCallback: (fn: unknown) => fn,
    useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
      const inst = activeInstance!
      const index = effectCursor++
      const prev = inst.effects[index]
      const changed = !prev || !deps || !prev.deps
        || deps.length !== prev.deps.length
        || deps.some((value, i) => !Object.is(value, prev.deps![i]))
      if (changed) {
        prev?.cleanup?.()
        const nextCleanup = effect()
        inst.effects[index] = { deps, cleanup: typeof nextCleanup === 'function' ? nextCleanup : undefined }
      }
    },
    useSyncExternalStore: (_sub: unknown, snap: () => unknown) => snap(),
  }
  const renderTree = (root: Node): Node[] => {
    const seen = new Set<string>()
    const visit = (node: unknown, path: string): Node[] => {
      if (Array.isArray(node)) {
        return node.flatMap((child, idx) => {
          const childKey = child && typeof child === 'object' && 'key' in child && (child as Node).key != null
            ? `k:${String((child as Node).key)}`
            : `i:${idx}`
          return visit(child, `${path}/${childKey}`)
        })
      }
      if (!node || typeof node !== 'object' || !('props' in node)) return []
      const el = node as Node
      if (typeof el.type === 'function') {
        const instId = path
        let inst = instances.get(instId)
        if (!inst || inst.type !== el.type) {
          if (inst) unmountInstance(instId, inst)
          inst = { type: el.type, states: [], memos: [], effects: [] }
          instances.set(instId, inst)
        }
        seen.add(instId)
        const prevInst = activeInstance
        const prevStateCursor = stateCursor
        const prevMemoCursor = memoCursor
        const prevEffectCursor = effectCursor
        activeInstance = inst
        stateCursor = 0
        memoCursor = 0
        effectCursor = 0
        let out: unknown
        try {
          out = (el.type as (props: Record<string, unknown>) => unknown)(el.props)
        } finally {
          activeInstance = prevInst
          stateCursor = prevStateCursor
          memoCursor = prevMemoCursor
          effectCursor = prevEffectCursor
        }
        return [el, ...visit(out, `${path}/fn`)]
      }
      const outNodes: Node[] = [el]
      if (el.props.children !== undefined) {
        outNodes.push(...visit(el.props.children, `${path}/c`))
      }
      if (Array.isArray(el.props.sections)) {
        for (let sIdx = 0; sIdx < el.props.sections.length; sIdx++) {
          const section = el.props.sections[sIdx]
          const sKey = section?.group != null ? String(section.group) : String(sIdx)
          if (typeof el.props.renderSectionHeader === 'function') {
            outNodes.push(...visit(el.props.renderSectionHeader({ section }), `${path}/sh:${sKey}`))
          }
          if (typeof el.props.renderItem === 'function') {
            const data = section.data ?? []
            for (let iIdx = 0; iIdx < data.length; iIdx++) {
              const item = data[iIdx]
              const itemKey = typeof el.props.keyExtractor === 'function'
                ? String(el.props.keyExtractor(item, iIdx))
                : String(iIdx)
              outNodes.push(...visit(el.props.renderItem({ item, section }), `${path}/si:${sKey}/${itemKey}`))
            }
          }
        }
      }
      return outNodes
    }
    const result = visit(root, 'root')
    for (const [id, inst] of [...instances.entries()]) {
      if (!seen.has(id)) unmountInstance(id, inst)
    }
    return result
  }
  const cleanup = () => {
    for (const [id, inst] of [...instances.entries()]) unmountInstance(id, inst)
  }
  return { jsx, react, renderTree, cleanup }
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!node || typeof node !== 'object' || !('props' in node)) return ''
  const el = node as Node
  if (typeof el.props.label === 'string') return el.props.label
  return textOf(el.props.children)
}

function findButtons(nodes: Node[], label: string): Node[] {
  return nodes.filter(node => (
    (node.props?.accessibilityRole === 'button' && textOf(node).trim() === label)
    || (node.type === 'DeepViewButton' && node.props?.label === label)
  ))
}

function findButton(nodes: Node[], label: string): Node | undefined {
  return findButtons(nodes, label)[0]
}

function findAlerts(nodes: Node[]): string[] {
  return nodes
    .filter(node => node.props?.accessibilityRole === 'alert')
    .map(node => textOf(node).trim())
    .filter(Boolean)
}

function loadPendingCards(
  renderer: ReturnType<typeof createRenderer>,
  options: {
    platform?: 'ios' | 'android' | 'web'
    canCall?: (endpoint: string, platformOs?: string) => boolean
    drafts?: Map<string, unknown>
  } = {},
) {
  const { jsx, react } = renderer
  const platform = options.platform ?? 'ios'
  const drafts = options.drafts ?? new Map<string, unknown>()
  const modules: Record<string, unknown> = {
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    react,
    'expo-haptics': {
      NotificationFeedbackType: { Success: 'success', Warning: 'warning' },
      notificationAsync: async () => {},
      selectionAsync: async () => {},
    },
    'react-native': {
      Platform: { OS: platform },
      Pressable: 'Pressable',
      StyleSheet: { create: (s: unknown) => s },
      Text: 'Text',
      TextInput: 'TextInput',
      View: 'View',
    },
    '../../team/connectors.ts': { connectorCanConnectOnMobile: () => true },
    '../../../../ds-bot/src/shared/browser-endpoints.js': {
      canCallEndpoint: options.canCall ?? canCallEndpoint,
    },
    '../../../../ds-bot/src/shared/learning-card-model.js': {
      agentEditRows: () => [],
      answerKeepsCard: () => true,
      lineDiff: () => [],
    },
    '../../ui/i18n.ts': {
      cardFailureReasonText: () => '',
      t: (key: string) => key,
    },
    '../../ui/DeepViewCard.tsx': {
      DeepViewBadge: 'DeepViewBadge',
      DeepViewButton: 'DeepViewButton',
      DeepViewCard: 'DeepViewCard',
      DeepViewMetaChip: 'DeepViewMetaChip',
    },
    '../../ui/tokens.ts': {
      MONO: 'monospace',
      radius: { option: 8, input: 8, pill: 99 },
      type: { small: {}, caption: {}, settingsRow: {} },
    },
    './draft-state.ts': {
      clearDrafts,
      useDrafts: () => drafts,
      usePersistentState: (_key: string, initial: unknown) => react.useState(initial),
    },
    './sensitive-wipe.ts': { useSensitiveWipe: () => {} },
    './view.tsx': { ViewCard: 'ViewCard' },
    './failure-copy.ts': {
      blockedActions: () => ({}),
      blockedFailureMessage: () => '',
      failureCardActions: () => ({}),
      failureText: () => '',
      offersModelFix: () => false,
    },
  }

  const exports: Record<string, any> = {}
  runInNewContext(pendingCardsSource, {
    exports,
    require: (name: string) => modules[name] ?? {},
    setTimeout,
    clearTimeout,
  })
  return { exports, drafts }
}

function mountNeedsYou(options: {
  team: TeamState
  platform?: 'ios' | 'android' | 'web'
  call?: (endpoint: string, payload?: unknown) => Promise<unknown>
  refresh?: () => void
}) {
  const renderer = createRenderer()
  const { jsx, react, renderTree, cleanup } = renderer
  const platform = options.platform ?? 'ios'
  let currentTeam = options.team
  const call = options.call ?? (async () => ({}))
  const refresh = options.refresh ?? (() => {})
  const haptics: string[] = []
  const pendingCards = loadPendingCards(renderer, { platform }).exports

  const modules: Record<string, unknown> = {
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    react,
    'react-native': {
      AppState: { addEventListener: () => ({ remove() {} }) },
      KeyboardAvoidingView: 'KeyboardAvoidingView',
      Platform: { OS: platform },
      Pressable: 'Pressable',
      ScrollView: 'ScrollView',
      SectionList: 'SectionList',
      StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
      Text: 'Text',
      View: 'View',
    },
    'expo-haptics': {
      NotificationFeedbackType: { Success: 'success', Warning: 'warning' },
      notificationAsync: async (kind: string) => { haptics.push(kind) },
      selectionAsync: async () => {},
    },
    'react-native-safe-area-context': {
      useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
    },
    '../../../ds-bot/src/shared/browser-endpoints.js': { canCallEndpoint },
    '../../../ds-bot/src/shared/inbox-text.js': { INBOX_SECTIONS, inboxTag },
    '../../../ds-bot/src/shared/mark-states.js': { isComputerHandoff },
    '../nav/pending.ts': pendingNav,
    '../team/context.tsx': {
      useTeam: () => ({
        team: currentTeam,
        call,
        refresh,
        computer: { hostDeviceId: 'h1' },
        online: true,
      }),
    },
    '../team/seen.ts': {
      isUnread: () => false,
      seenVersion: () => 0,
      subscribeSeen: () => () => {},
    },
    '../ui/i18n.ts': {
      t: (key: string, params?: Record<string, string | number>) => {
        if (!params) return key
        return key.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
      },
    },
    '../ui/icons.tsx': { CheckIcon: 'CheckIcon', ChevronRightIcon: 'ChevronRightIcon', InboxIcon: 'InboxIcon' },
    '../ui/marks.tsx': { Avatar: 'Avatar', RoomAvatar: 'RoomAvatar' },
    '../ui/phrases.ts': { roomTitle: (room: { name: string }) => room.name },
    '../ui/tokens.ts': {
      radius: { pill: 99, card: 12, item: 8, row: 10 },
      type: { small: {}, caption: {}, rowPreview: {} },
      useTheme: () => ({ p: palette, dark: false }),
    },
    './chat/pending-cards.tsx': {
      ApprovalBody: 'ApprovalBody',
      ComputerAskBody: 'ComputerAskBody',
      ConnectorBody: 'ConnectorBody',
      HandoffBody: pendingCards.HandoffBody,
      LearningBody: 'LearningBody',
      MailBody: 'MailBody',
      QuestionBody: 'QuestionBody',
      SecretBody: 'SecretBody',
      learningTitle: () => 'Learning',
      secretTitle: () => 'Secret',
    },
    './chat/draft-state.ts': {
      DraftProvider: ({ children }: { children: unknown }) => children,
      keepDrafts,
    },
    './chat/sensitive-wipe.ts': {
      createSensitiveWipeRegistry: () => ({ wipeAll() {} }),
      SensitiveWipeProvider: ({ children }: { children: unknown }) => children,
    },
    './chat/settled.ts': { cleanPreview: (s: string) => s },
    './chat/view.tsx': { ViewBlueprintBody: 'ViewBlueprintBody' },
    './use-foreground-active.ts': { useForegroundActive: () => true },
  }

  const exports: Record<string, any> = {}
  runInNewContext(needsYouSource, {
    exports,
    require: (name: string) => modules[name] ?? {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  })

  const render = (props: Record<string, unknown> = {}) => {
    const tree = renderTree({ type: exports.NeedsYou, props: { onOpen: () => {}, ...props } })
    return { tree }
  }

  return {
    render,
    setTeam: (next: TeamState) => { currentTeam = next },
    haptics,
    hasOwnAction: exports.hasOwnAction as (item: pendingNav.PendingItem, bot: Bot | undefined, team: TeamState | null, hasOpenBotDetails?: boolean) => boolean,
    cleanup,
  }
}

function mountPendingCards(options: {
  platform?: 'ios' | 'android' | 'web'
  canCall?: (endpoint: string, platformOs?: string) => boolean
  drafts?: Map<string, unknown>
}) {
  const renderer = createRenderer()
  const { renderTree, cleanup } = renderer
  const { exports, drafts } = loadPendingCards(renderer, options)

  return {
    drafts,
    renderQuestion: (props: Record<string, unknown>) => renderTree({ type: exports.QuestionBody, props: { p: palette, ...props } }),
    renderApproval: (props: Record<string, unknown>) => renderTree({ type: exports.ApprovalBody, props: { p: palette, ...props } }),
    cleanup,
  }
}

test('blocked card offers Retry + Dismiss on native, guards duplicate dismisses, and surfaces errors', async (t) => {
  const calls: { endpoint: string; payload: unknown }[] = []
  let resolveCall!: () => void
  let failNext = false
  let refreshed = 0
  const team: TeamState = {
    revision: 1,
    bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
    inbox: {
      count: 1,
      counts: { decide: 0, fix: 1, suggest: 0 },
      items: [{ id: 'blocked:b1', kind: 'blocked', group: 'fix', ref: 'b1', at: 1234, botId: 'b1', sessionId: 's1', text: 'auth' }],
    },
  }
  const app = mountNeedsYou({
    team,
    platform: 'ios',
    refresh: () => { refreshed += 1 },
    call: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (failNext) return Promise.reject(new Error('Host offline'))
      return new Promise<void>(resolve => { resolveCall = resolve })
    },
  })
  t.after(app.cleanup)

  const { tree } = app.render()
  assert.ok(findButton(tree, 'Retry'), 'native blocked card shows Retry')
  const dismiss = findButton(tree, 'Dismiss')
  assert.ok(dismiss, 'native blocked card shows Dismiss')
  assert.equal(findButton(tree, 'Dismiss all'), undefined, 'Dismiss all stays hidden with only one blocked card')

  // First tap fires dismiss-blocked; second tap while in flight is ignored by busyRef.
  dismiss.props.onPress()
  dismiss.props.onPress()
  await Promise.resolve()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ endpoint: 'dismiss-blocked', payload: { botId: 'b1', at: 1234 } }])

  const beforeRefresh = refreshed
  resolveCall()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(refreshed, beforeRefresh + 1, 'successful dismiss triggers refresh')

  // Failure surfaces inline error.
  failNext = true
  dismiss.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))
  const afterError = app.render().tree
  assert.ok(findAlerts(afterError).some(msg => msg.includes('Host offline')))
})

test('blocked card on web hides Retry but keeps Dismiss and hasOwnAction stays true', (t) => {
  const team: TeamState = {
    revision: 1,
    bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
    inbox: {
      count: 1,
      counts: { decide: 0, fix: 1, suggest: 0 },
      items: [{ id: 'blocked:b1', kind: 'blocked', group: 'fix', ref: 'b1', at: 55, botId: 'b1', sessionId: 's1', text: 'auth' }],
    },
  }
  const app = mountNeedsYou({ team, platform: 'web' })
  t.after(app.cleanup)

  const { tree } = app.render()
  assert.equal(findButton(tree, 'Retry'), undefined, 'web hides Retry because resume is not browser-allowed')
  assert.ok(findButton(tree, 'Dismiss'), 'web keeps Dismiss because dismiss-blocked is browser-allowed')
  const [item] = pendingNav.pendingItemsOf(team)
  assert.equal(app.hasOwnAction(item, team.bots[0], team), true)
})

test('fix section header shows Dismiss all for 2+ active blocked cards and sends items payload', async (t) => {
  const calls: { endpoint: string; payload: unknown }[] = []
  let resolveCall!: () => void
  const team: TeamState = {
    revision: 1,
    bots: [
      { id: 'b1', name: 'Chief', sessionId: 's1' },
      { id: 'b2', name: 'Coder', sessionId: 's2' },
    ],
    inbox: {
      count: 2,
      counts: { decide: 0, fix: 2, suggest: 0 },
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', ref: 'b1', at: 100, botId: 'b1', text: 'auth' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', ref: 'b2', at: 200, botId: 'b2', text: 'rate_limit' },
      ],
    },
  }
  const app = mountNeedsYou({
    team,
    platform: 'ios',
    call: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      return new Promise<void>(resolve => { resolveCall = resolve })
    },
  })
  t.after(app.cleanup)

  const { tree } = app.render()
  const dismissAll = findButton(tree, 'Dismiss all')
  assert.ok(dismissAll, 'Dismiss all button appears when 2+ active blocked cards are visible')

  dismissAll.props.onPress()
  dismissAll.props.onPress()
  await Promise.resolve()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{
    endpoint: 'dismiss-blocked',
    payload: { items: [{ botId: 'b1', at: 100 }, { botId: 'b2', at: 200 }] },
  }])
  resolveCall()
  await new Promise(resolve => setTimeout(resolve, 10))
})

test('skipped dismiss-blocked (stale at) surfaces refresh notice without success haptics', async (t) => {
  let refreshed = 0
  const team: TeamState = {
    revision: 1,
    bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
    inbox: {
      count: 1,
      counts: { decide: 0, fix: 1, suggest: 0 },
      items: [{ id: 'blocked:b1', kind: 'blocked', group: 'fix', ref: 'b1', at: 100, botId: 'b1', sessionId: 's1', text: 'auth' }],
    },
  }
  const app = mountNeedsYou({
    team,
    platform: 'ios',
    refresh: () => { refreshed += 1 },
    call: async () => ({ dismissed: [] }),
  })
  t.after(app.cleanup)

  const { tree } = app.render()
  const dismiss = findButton(tree, 'Dismiss')
  assert.ok(dismiss)
  const beforeRefresh = refreshed
  dismiss.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))

  const afterSkipped = app.render().tree
  assert.equal(app.haptics.length, 0, 'skipped single dismiss must not trigger success haptics')
  assert.equal(refreshed, beforeRefresh + 1, 'skipped single dismiss still refreshes state')
  assert.ok(
    findAlerts(afterSkipped).some(msg => msg.includes('This item updated. Review it and try again.')),
    'skipped single dismiss surfaces refresh/retry notice',
  )
})

test('batch Dismiss all surfaces skipped notice without success haptics and clears error when fix items change', async (t) => {
  let refreshed = 0
  let mode: 'skip' | 'reject' = 'skip'
  const twoBlocked: TeamState = {
    revision: 1,
    bots: [
      { id: 'b1', name: 'Chief', sessionId: 's1' },
      { id: 'b2', name: 'Coder', sessionId: 's2' },
    ],
    inbox: {
      count: 2,
      counts: { decide: 0, fix: 2, suggest: 0 },
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', ref: 'b1', at: 100, botId: 'b1', text: 'auth' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', ref: 'b2', at: 200, botId: 'b2', text: 'rate_limit' },
      ],
    },
  }
  const app = mountNeedsYou({
    team: twoBlocked,
    platform: 'ios',
    refresh: () => { refreshed += 1 },
    call: async () => {
      if (mode === 'reject') throw new Error('Network down')
      // Mirror link.ts: host reply attaches updated team state (b1 dismissed, b2 updated to at=300) before resolving.
      app.setTeam({
        revision: 2,
        bots: twoBlocked.bots,
        inbox: {
          count: 1,
          counts: { decide: 0, fix: 1, suggest: 0 },
          items: [
            { id: 'blocked:b2', kind: 'blocked', group: 'fix', ref: 'b2', at: 300, botId: 'b2', text: 'rate_limit' },
          ],
        },
      })
      return { dismissed: ['b1'] }
    },
  })
  t.after(app.cleanup)

  const dismissAll = findButton(app.render().tree, 'Dismiss all')
  assert.ok(dismissAll)
  const beforeRefresh = refreshed
  dismissAll.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))

  const afterPartial = app.render().tree
  assert.equal(app.haptics.length, 0, 'partial batch dismiss must not trigger success haptics')
  assert.equal(refreshed, beforeRefresh + 1, 'partial batch dismiss refreshes state')
  assert.equal(findButton(afterPartial, 'Dismiss all'), undefined, 'Dismiss all hides once only 1 blocked card remains')
  assert.ok(
    findAlerts(afterPartial).some(msg => msg.includes('Some items updated. Review them and try again.')),
    'partial batch dismiss notice stays visible even after host reply shrinks fix batch to the skipped item',
  )
  // Re-render to confirm useEffect does not wipe the notice on the commit pass.
  const afterPartialCommit = app.render().tree
  assert.ok(
    findAlerts(afterPartialCommit).some(msg => msg.includes('Some items updated. Review them and try again.')),
    'partial batch dismiss notice survives subsequent render commit',
  )

  // Once the remaining skipped item leaves fix, the notice clears automatically.
  app.setTeam({
    revision: 3,
    bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
    inbox: {
      count: 1,
      counts: { decide: 0, fix: 1, suggest: 0 },
      items: [{ id: 'model:b1', kind: 'model', group: 'fix', ref: 'b1', at: 350, botId: 'b1', text: 'Pick a model' }],
    },
  })
  assert.deepEqual(findAlerts(app.render().tree), [], 'partial skip notice clears once skipped item leaves fix')

  // Trigger a network failure on Dismiss all, then replace fix section with an unrelated model card.
  app.setTeam(twoBlocked)
  const restored = app.render().tree
  mode = 'reject'
  findButton(restored, 'Dismiss all')!.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))
  const afterReject = app.render().tree
  assert.ok(findAlerts(afterReject).some(msg => msg.includes('Network down')))

  app.setTeam({
    revision: 4,
    bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
    inbox: {
      count: 1,
      counts: { decide: 0, fix: 1, suggest: 0 },
      items: [{ id: 'model:b1', kind: 'model', group: 'fix', ref: 'b1', at: 400, botId: 'b1', text: 'Pick a model' }],
    },
  })
  const afterModelOnly = app.render().tree
  assert.equal(findButton(afterModelOnly, 'Dismiss all'), undefined)
  assert.deepEqual(findAlerts(afterModelOnly), [], 'dismissAllError clears when fix blocked batch changes')
})

test('skipped Dismiss all notice survives at-timestamp reorder and unrelated card onSettled', async (t) => {
  const twoBlockedAndRoomPaused: TeamState = {
    revision: 1,
    bots: [
      { id: 'b1', name: 'Chief', sessionId: 's1' },
      { id: 'b2', name: 'Coder', sessionId: 's2' },
    ],
    rooms: [{ id: 'r1', name: 'Ops', members: ['b1'], admin: 'b1' }],
    inbox: {
      count: 3,
      counts: { decide: 0, fix: 3, suggest: 0 },
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', ref: 'b1', at: 100, botId: 'b1', text: 'auth' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', ref: 'b2', at: 200, botId: 'b2', text: 'rate_limit' },
        { id: 'room-paused:r1', kind: 'room-paused', group: 'fix', ref: 'r1', at: 300, roomId: 'r1', text: 'Paused room' },
      ],
    },
  }
  const app = mountNeedsYou({
    team: twoBlockedAndRoomPaused,
    platform: 'ios',
    call: async (endpoint) => (endpoint === 'dismiss-blocked' ? { dismissed: [] } : {}),
  })
  t.after(app.cleanup)

  findButton(app.render().tree, 'Dismiss all')!.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(
    findAlerts(app.render().tree).some(msg => msg.includes('Some items updated. Review them and try again.')),
    'skipped batch notice appears before reorder',
  )

  // Refresh returns updated `at` timestamps that flip the sort order of the same two blocked bots.
  app.setTeam({
    ...twoBlockedAndRoomPaused,
    revision: 2,
    inbox: {
      count: 3,
      counts: { decide: 0, fix: 3, suggest: 0 },
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', ref: 'b1', at: 350, botId: 'b1', text: 'auth' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', ref: 'b2', at: 250, botId: 'b2', text: 'rate_limit' },
        { id: 'room-paused:r1', kind: 'room-paused', group: 'fix', ref: 'r1', at: 300, roomId: 'r1', text: 'Paused room' },
      ],
    },
  })
  const afterReorder = app.render().tree
  assert.ok(
    findAlerts(afterReorder).some(msg => msg.includes('Some items updated. Review them and try again.')),
    'skipped batch notice persists when same batch reorders by at',
  )

  // Settling an unrelated card action (Continue on room-paused) must not clear the batch notice.
  const continueBtn = findButton(afterReorder, 'Continue')
  assert.ok(continueBtn)
  continueBtn.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(
    findAlerts(app.render().tree).some(msg => msg.includes('Some items updated. Review them and try again.')),
    'unrelated card onSettled does not clear dismissAllError',
  )
})

test('Dismiss all and single-card blocked actions mutually exclude overlapping requests', async (t) => {
  const calls: { endpoint: string; payload: unknown }[] = []
  let resolveCurrent!: (value: unknown) => void
  const team: TeamState = {
    revision: 1,
    bots: [
      { id: 'b1', name: 'Chief', sessionId: 's1' },
      { id: 'b2', name: 'Coder', sessionId: 's2' },
    ],
    inbox: {
      count: 2,
      counts: { decide: 0, fix: 2, suggest: 0 },
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', ref: 'b1', at: 100, botId: 'b1', text: 'auth' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', ref: 'b2', at: 200, botId: 'b2', text: 'rate_limit' },
      ],
    },
  }
  const app = mountNeedsYou({
    team,
    platform: 'ios',
    call: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      return new Promise(resolve => { resolveCurrent = resolve })
    },
  })
  t.after(app.cleanup)

  // 1) Start Dismiss all -> single-card Dismiss/Retry are disabled and ignored while batch is in flight.
  const initialTree = app.render().tree
  const dismissAll = findButton(initialTree, 'Dismiss all')!
  const singleDismiss = findButtons(initialTree, 'Dismiss')[0]!
  dismissAll.props.onPress()
  singleDismiss.props.onPress()
  await Promise.resolve()
  assert.equal(calls.length, 1, 'single-card Dismiss ignored while Dismiss all is in flight')
  const duringBatch = app.render().tree
  assert.equal(findButtons(duringBatch, 'Dismiss')[0]!.props.disabled, true, 'single-card Dismiss button disabled during Dismiss all')
  assert.equal(findButtons(duringBatch, 'Retry')[0]!.props.disabled, true, 'single-card Retry button disabled during Dismiss all')

  resolveCurrent({ dismissed: ['b1', 'b2'] })
  await new Promise(resolve => setTimeout(resolve, 10))

  // 2) Start single-card Dismiss -> Dismiss all is disabled and ignored while single card is in flight.
  const afterBatchTree = app.render().tree
  const singleDismiss2 = findButtons(afterBatchTree, 'Dismiss')[0]!
  const dismissAll2 = findButton(afterBatchTree, 'Dismiss all')!
  singleDismiss2.props.onPress()
  dismissAll2.props.onPress()
  await Promise.resolve()
  assert.equal(calls.length, 2, 'Dismiss all ignored while single-card Dismiss is in flight')
  const duringSingle = app.render().tree
  assert.equal(findButton(duringSingle, 'Dismiss all')!.props.disabled, true, 'Dismiss all button disabled during single-card Dismiss')

  resolveCurrent({ dismissed: ['b1'] })
  await new Promise(resolve => setTimeout(resolve, 10))
})

test('in-flight single-card blocked Dismiss keeps Dismiss all and card actions disabled across tab switch', async (t) => {
  const calls: { endpoint: string; payload: unknown }[] = []
  let resolveSingle!: (value: unknown) => void
  const team: TeamState = {
    revision: 1,
    bots: [
      { id: 'b1', name: 'Chief', sessionId: 's1' },
      { id: 'b2', name: 'Coder', sessionId: 's2' },
    ],
    inbox: {
      count: 2,
      counts: { decide: 0, fix: 2, suggest: 0 },
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', ref: 'b1', at: 100, botId: 'b1', text: 'auth' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', ref: 'b2', at: 200, botId: 'b2', text: 'rate_limit' },
      ],
    },
  }
  const app = mountNeedsYou({
    team,
    platform: 'ios',
    call: (endpoint, payload) => {
      calls.push({ endpoint, payload })
      return new Promise(resolve => { resolveSingle = resolve })
    },
  })
  t.after(app.cleanup)

  const initialTree = app.render().tree
  findButtons(initialTree, 'Dismiss')[0]!.props.onPress()
  await Promise.resolve()
  assert.equal(calls.length, 1)

  // Switch to "New replies" (unmounts SectionList and all ItemBody instances) and back to "Waiting for you".
  const repliesTab = initialTree.find(node => node.props?.accessibilityRole === 'tab' && textOf(node).includes('New replies'))
  assert.ok(repliesTab, 'New replies tab exists')
  ;(repliesTab.props.onPress as () => void)()
  const onReplies = app.render().tree
  assert.equal(findButton(onReplies, 'Dismiss all'), undefined, 'SectionList unmounted on New replies tab')

  const waitTab = onReplies.find(node => node.props?.accessibilityRole === 'tab' && textOf(node).includes('Waiting for you'))
  assert.ok(waitTab, 'Waiting for you tab exists')
  ;(waitTab.props.onPress as () => void)()
  const backOnWait = app.render().tree

  // While the single-card Dismiss is still in flight, Dismiss all AND b1's remounted buttons remain disabled and guarded.
  const dismissAllAfterReturn = findButton(backOnWait, 'Dismiss all')!
  const b1DismissAfterReturn = findButtons(backOnWait, 'Dismiss')[0]!
  const b1RetryAfterReturn = findButtons(backOnWait, 'Retry')[0]!
  assert.equal(dismissAllAfterReturn.props.disabled, true, 'Dismiss all stays disabled after tab switch while single Dismiss is in flight')
  assert.equal(b1DismissAfterReturn.props.disabled, true, 'remounted blocked card Dismiss stays disabled while in flight')
  assert.equal(b1RetryAfterReturn.props.disabled, true, 'remounted blocked card Retry stays disabled while in flight')
  ;(dismissAllAfterReturn.props.onPress as () => void)()
  ;(b1DismissAfterReturn.props.onPress as () => void)()
  await Promise.resolve()
  assert.equal(calls.length, 1, 'neither Dismiss all nor remounted card submits a duplicate request while in flight')

  // Once the in-flight request settles, the lock clears.
  resolveSingle({ dismissed: ['b1'] })
  await new Promise(resolve => setTimeout(resolve, 10))
  const afterSettle = app.render().tree
  assert.equal(findButton(afterSettle, 'Dismiss all')!.props.disabled, false, 'Dismiss all re-enables after in-flight single Dismiss settles')
})

test('browser handoff card wires onViewBrowser to HandoffBody onView', (t) => {
  const viewed: Bot[] = []
  const bot: Bot = { id: 'b1', name: 'Chief', sessionId: 's1' }
  const team: TeamState = {
    revision: 1,
    bots: [bot],
    browserHolds: { b1: { callId: 'call-1', reason: 'verification', note: 'Solve captcha' } },
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'handoff:call-1', kind: 'handoff', group: 'decide', ref: 'call-1', at: 10, botId: 'b1', surface: 'browser', text: 'Solve captcha' }],
    },
  }
  const app = mountNeedsYou({ team, platform: 'ios' })
  t.after(app.cleanup)

  const { tree } = app.render({ onViewBrowser: (target: Bot) => viewed.push(target) })
  const viewBtn = findButton(tree, 'Card')
  assert.ok(viewBtn, 'real HandoffBody renders Card button when onViewBrowser is provided')
  assert.ok(findButton(tree, 'Skip'), 'real HandoffBody renders Skip button')
  assert.ok(findButton(tree, 'Done'), 'real HandoffBody renders Done button')
  viewBtn.props.onPress()
  assert.deepEqual(viewed, [bot])

  const withoutView = app.render().tree
  assert.equal(findButton(withoutView, 'Card'), undefined, 'real HandoffBody omits Card button when onViewBrowser is omitted')
  assert.ok(findButton(withoutView, 'Skip'))
  assert.ok(findButton(withoutView, 'Done'))
})

test('goal card renders two-tap stop for active waiting goals on native and falls back to Open in chat on web', async (t) => {
  const calls: { endpoint: string; payload: unknown }[] = []
  const activeTeam: TeamState = {
    revision: 1,
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{
      id: 'r1',
      name: 'Release team',
      members: ['b1'],
      admin: 'b1',
      goal: { id: 'g1', title: 'Ship v2', status: 'active', idle: true, current: 0, stages: [{ title: 'QA pass' }] },
    }],
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'goal:g1', kind: 'goal', group: 'decide', ref: 'g1', at: 50, roomId: 'r1', botId: 'b1', text: 'QA pass' }],
    },
  }

  const nativeApp = mountNeedsYou({
    team: activeTeam,
    platform: 'ios',
    call: async (endpoint, payload) => { calls.push({ endpoint, payload }) },
  })
  t.after(nativeApp.cleanup)

  const [goalItem] = pendingNav.pendingItemsOf(activeTeam)
  assert.equal(nativeApp.hasOwnAction(goalItem, activeTeam.bots[0], activeTeam), true)

  const activeTree = nativeApp.render().tree
  const stopBtn = findButton(activeTree, 'Stop')
  assert.ok(stopBtn, 'active goal renders Stop')
  assert.equal(findButton(activeTree, 'Pause'), undefined, 'active goal does not offer one-way Pause without mobile Resume')
  assert.equal(findButton(activeTree, 'Resume'), undefined)

  // First tap arms Stop without calling goal-control yet; second tap confirms stop.
  stopBtn.props.onPress()
  assert.equal(calls.length, 0, 'first Stop tap only arms confirmation')
  const armedTree = nativeApp.render().tree
  const confirmStop = findButton(armedTree, 'Stop the goal?')
  assert.ok(confirmStop, 'armed Stop changes label to Stop the goal?')
  confirmStop.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { endpoint: 'goal-control', payload: { roomId: 'r1', goalId: 'g1', action: 'stop' } })

  // Paused goal is not emitted by host inbox and falls back to Open in chat if present.
  const pausedTeam: TeamState = {
    ...activeTeam,
    rooms: [{
      ...activeTeam.rooms![0],
      goal: { id: 'g1', title: 'Ship v2', status: 'paused', current: 0, stages: [{ title: 'QA pass' }] },
    }],
  }
  assert.equal(nativeApp.hasOwnAction(goalItem, pausedTeam.bots[0], pausedTeam), false)

  // Web falls back cleanly to Open in chat without dead goal-control buttons.
  const webApp = mountNeedsYou({ team: activeTeam, platform: 'web' })
  t.after(webApp.cleanup)
  assert.equal(webApp.hasOwnAction(goalItem, activeTeam.bots[0], activeTeam), false)
  const webTree = webApp.render().tree
  assert.equal(findButton(webTree, 'Stop'), undefined)
  assert.ok(findButton(webTree, 'Open in chat'))
})

test('model card opens BotDetails for the target botId and updates hasOwnAction', (t) => {
  const opened: string[] = []
  const team: TeamState = {
    revision: 1,
    bots: [{ id: 'b2', name: 'Researcher' }],
    inbox: {
      count: 1,
      counts: { decide: 0, fix: 1, suggest: 0 },
      items: [{ id: 'model:b2', kind: 'model', group: 'fix', ref: 'b2', at: 20, botId: 'b2' }],
    },
  }
  const app = mountNeedsYou({ team, platform: 'ios' })
  t.after(app.cleanup)

  const [modelItem] = pendingNav.pendingItemsOf(team)
  assert.equal(app.hasOwnAction(modelItem, team.bots[0], team, true), true)
  assert.equal(app.hasOwnAction(modelItem, team.bots[0], team, false), false)

  const { tree } = app.render({ onOpenBotDetails: (botId: string) => opened.push(botId) })
  const pickBtn = findButton(tree, 'Choose a model')
  assert.ok(pickBtn, 'model card renders Choose a model button')
  pickBtn.props.onPress()
  assert.deepEqual(opened, ['b2'])
})

test('QuestionBody Dismiss calls dismiss-question, clears drafts, guards busyRef, and respects canCallEndpoint', async (t) => {
  const calls: { endpoint: string; payload: unknown }[] = []
  let resolveCall!: () => void
  const drafts = new Map<string, unknown>([
    ['question:s1:q1/custom', 'draft answer'],
    ['question:s1:q1/picked', new Set(['A'])],
    ['question:s2:q2/custom', 'other draft'],
  ])
  const cards = mountPendingCards({ platform: 'ios', drafts })
  t.after(cards.cleanup)

  const tree = cards.renderQuestion({
    sessionId: 's1',
    question: { id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] },
    call: (endpoint: string, payload: unknown) => {
      calls.push({ endpoint, payload })
      return new Promise<void>(resolve => { resolveCall = resolve })
    },
  })
  const dismiss = findButton(tree, 'Dismiss')
  assert.ok(dismiss, 'QuestionBody renders Dismiss button')
  dismiss.props.onPress()
  dismiss.props.onPress()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ endpoint: 'dismiss-question', payload: { sessionId: 's1' } }])

  resolveCall()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual([...drafts.keys()], ['question:s2:q2/custom'], 'dismissing clears only this question drafts')

  // Hidden when canCallEndpoint('dismiss-question', Platform.OS) is false.
  const restricted = mountPendingCards({
    platform: 'web',
    canCall: endpoint => endpoint !== 'dismiss-question',
  })
  t.after(restricted.cleanup)
  const hiddenTree = restricted.renderQuestion({
    sessionId: 's1',
    question: { id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] },
    call: async () => {},
  })
  assert.equal(findButton(hiddenTree, 'Dismiss'), undefined, 'Dismiss button hides when dismiss-question is not allowed')
})

test('QuestionBody.send surfaces failure.message before falling back to closed-question copy', async (t) => {
  const cards = mountPendingCards({ platform: 'ios' })
  t.after(cards.cleanup)
  let nextError: unknown = new Error('Host offline')
  const props = {
    sessionId: 's1',
    question: { id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] },
    call: async () => { throw nextError },
  }

  const firstTree = cards.renderQuestion(props)
  findButton(firstTree, 'Yes')!.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(findAlerts(cards.renderQuestion(props)), ['Host offline'])

  nextError = new Error('')
  findButton(cards.renderQuestion(props), 'Yes')!.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(findAlerts(cards.renderQuestion(props)), ['This question is no longer open.'])
})

test('ApprovalBody remains limited to Reject and Allow once (no Always allow)', (t) => {
  const cards = mountPendingCards({ platform: 'ios' })
  t.after(cards.cleanup)
  const tree = cards.renderApproval({
    approval: { id: 'a1', sessionId: 's1', botId: 'b1', tool: 'bash', reason: 'Run tests', answerable: true },
    call: async () => {},
  })
  assert.ok(findButton(tree, 'Reject'))
  assert.ok(findButton(tree, 'Allow once'))
  assert.equal(findButton(tree, 'Always allow'), undefined)
})
