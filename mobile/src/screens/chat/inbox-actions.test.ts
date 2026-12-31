import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { canCallEndpoint } from '../../../../ds-bot/src/shared/browser-endpoints.js'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

let hooks: ReturnType<typeof registerHooks> | undefined
let QuestionBodyFn: any
let ApprovalBodyFn: any
let HandoffBodyFn: any
let PendingTailCardFn: any
let NeedsYouFn: any

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === 'react' ||
        specifier === 'react/jsx-runtime' ||
        specifier === 'react-native' ||
        specifier === 'expo-haptics' ||
        specifier === '@react-navigation/native' ||
        specifier === 'react-native-safe-area-context' ||
        specifier === '../../ui/DeepViewCard.tsx' ||
        specifier === '../../ui/i18n.ts' ||
        specifier === '../../ui/tokens.ts' ||
        specifier === '../ui/i18n.ts' ||
        specifier === '../ui/icons.tsx' ||
        specifier === '../ui/marks.tsx' ||
        specifier === '../ui/tokens.ts' ||
        specifier === '../team/context.tsx' ||
        specifier === '../team/seen.ts' ||
        specifier === './draft-state.ts' ||
        specifier === './chat/draft-state.ts' ||
        specifier === './sensitive-wipe.ts' ||
        specifier === './chat/sensitive-wipe.ts' ||
        specifier === './chat/settled.ts' ||
        specifier === './view.tsx' ||
        specifier === './chat/view.tsx' ||
        specifier === '../../../../ds-bot/src/shared/browser-endpoints.js' ||
        specifier === '../../../ds-bot/src/shared/browser-endpoints.js'
      ) {
        return { url: `mock-q:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url.startsWith('file:') && url.endsWith('.tsx')) {
        const raw = readFileSync(fileURLToPath(url), 'utf8')
        const out = ts.transpileModule(raw, {
          fileName: fileURLToPath(url),
          compilerOptions: {
            jsx: ts.JsxEmit.ReactJSX,
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
        })
        return { format: 'module', shortCircuit: true, source: out.outputText }
      }
      if (url === 'mock-q:react') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const useState = (...a) => globalThis.__qHooks.useState(...a)
            export const useRef = (...a) => globalThis.__qHooks.useRef(...a)
            export const useEffect = (...a) => globalThis.__qHooks.useEffect(...a)
            export const useLayoutEffect = (...a) => globalThis.__qHooks.useLayoutEffect(...a)
            export const useMemo = (fn) => fn()
            export const useSyncExternalStore = (_sub, get) => get()
          `,
        }
      }
      if (url === 'mock-q:react/jsx-runtime') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const el = (type, props) => ({ type, props })
            export const jsx = el
            export const jsxs = el
            export const Fragment = 'Fragment'
          `,
        }
      }
      if (url === 'mock-q:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Platform = { get OS() { return globalThis.__qHooks.platform } }
            export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) }
            export const KeyboardAvoidingView = 'KeyboardAvoidingView'
            export const Pressable = 'Pressable'
            export const ScrollView = 'ScrollView'
            export const SectionList = 'SectionList'
            export const Text = 'Text'
            export const TextInput = 'TextInput'
            export const View = 'View'
            export const StyleSheet = { create: (s) => s, hairlineWidth: 1 }
          `,
        }
      }
      if (url === 'mock-q:expo-haptics') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const NotificationFeedbackType = { Success: 'success', Warning: 'warning' }
            export const notificationAsync = async (kind) => { globalThis.__qHaptics?.push(kind) }
            export const selectionAsync = async () => {}
          `,
        }
      }
      if (url === 'mock-q:@react-navigation/native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const useIsFocused = () => true`,
        }
      }
      if (url === 'mock-q:react-native-safe-area-context') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const useSafeAreaInsets = () => ({ top: 0, right: 0, bottom: 0, left: 0 })`,
        }
      }
      if (url === 'mock-q:../../ui/DeepViewCard.tsx') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const DeepViewBadge = 'DeepViewBadge'
            export const DeepViewButton = 'DeepViewButton'
            export const DeepViewCard = 'DeepViewCard'
            export const DeepViewMetaChip = 'DeepViewMetaChip'
          `,
        }
      }
      if (url === 'mock-q:../../ui/i18n.ts' || url === 'mock-q:../ui/i18n.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const t = (s) => s
            export const cardFailureReasonText = () => ''
          `,
        }
      }
      if (url === 'mock-q:../ui/icons.tsx') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const CheckIcon = 'CheckIcon'
            export const ChevronRightIcon = 'ChevronRightIcon'
            export const InboxIcon = 'InboxIcon'
          `,
        }
      }
      if (url === 'mock-q:../ui/marks.tsx') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Avatar = 'Avatar'
            export const RoomAvatar = 'RoomAvatar'
          `,
        }
      }
      if (url === 'mock-q:../ui/phrases.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const roomTitle = (r) => r?.name ?? 'Room'`,
        }
      }
      if (url === 'mock-q:../../ui/tokens.ts' || url === 'mock-q:../ui/tokens.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const MONO = 'monospace'
            export const radius = { option: 8, input: 8, card: 12, pill: 99, item: 6, row: 10 }
            export const type = { small: {}, caption: {}, settingsRow: {}, rowPreview: {} }
            export const useTheme = () => ({ p: globalThis.__qHooks.palette, dark: false })
          `,
        }
      }
      if (url === 'mock-q:../team/context.tsx') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const useTeam = () => globalThis.__qHooks.teamCtx`,
        }
      }
      if (url === 'mock-q:../team/seen.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const isUnread = () => false
            export const seenVersion = () => 0
            export const subscribeSeen = () => () => {}
          `,
        }
      }
      if (url === 'mock-q:./draft-state.ts' || url === 'mock-q:./chat/draft-state.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const DraftProvider = 'DraftProvider'
            export const useDrafts = () => globalThis.__qHooks.drafts
            export const clearDrafts = (drafts, prefix) => {
              if (!drafts) return
              for (const k of [...drafts.keys()]) {
                if (k === prefix || k.startsWith(prefix + '/')) drafts.delete(k)
              }
            }
            export const keepDrafts = () => {}
            export const usePersistentState = (key, init) => {
              const drafts = globalThis.__qHooks.drafts
              const initial = () => (key !== undefined && drafts?.has(key) ? drafts.get(key) : (typeof init === 'function' ? init() : init))
              return globalThis.__qHooks.useState(initial)
            }
          `,
        }
      }
      if (url === 'mock-q:./sensitive-wipe.ts' || url === 'mock-q:./chat/sensitive-wipe.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const SensitiveWipeProvider = 'SensitiveWipeProvider'
            export const createSensitiveWipeRegistry = () => ({ wipeAll() {} })
            export const useSensitiveWipe = () => {}
          `,
        }
      }
      if (url === 'mock-q:./chat/settled.ts') {
        return { format: 'module', shortCircuit: true, source: `export const cleanPreview = (s) => s` }
      }
      if (url === 'mock-q:./view.tsx' || url === 'mock-q:./chat/view.tsx') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const ViewCard = 'ViewCard'
            export const ViewBlueprintBody = 'ViewBlueprintBody'
          `,
        }
      }
      if (
        url === 'mock-q:../../../../ds-bot/src/shared/browser-endpoints.js' ||
        url === 'mock-q:../../../ds-bot/src/shared/browser-endpoints.js'
      ) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const canCallEndpoint = (...a) => globalThis.__qHooks.canCallEndpoint(...a)`,
        }
      }
      return nextLoad(url, context)
    },
  })
  ;(globalThis as any).__qHooks = {}
  const pendingMod = await import('./pending-cards.tsx')
  QuestionBodyFn = pendingMod.QuestionBody
  ApprovalBodyFn = pendingMod.ApprovalBody
  HandoffBodyFn = pendingMod.HandoffBody
  PendingTailCardFn = pendingMod.PendingTailCard
  const needsYouMod = await import('../NeedsYou.tsx')
  NeedsYouFn = needsYouMod.NeedsYou
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__qHooks
})

const palette = {
  main: '#fff',
  card: '#fff',
  ink: '#000',
  ink2: '#444',
  ink3: '#888',
  line: '#ddd',
  hover: '#eee',
  active: '#e0e0e0',
  accent: '#06f',
  accentInk: '#fff',
  danger: '#d00',
  green: '#0a0',
  amber: '#c80',
}

function findNodes(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (node.props?.children !== undefined) findNodes(node.props.children, pred, out)
  return out
}

function createHookRunner(extra: Record<string, unknown> = {}) {
  const states: any[] = []
  const refs: { current: any }[] = []
  const effectDeps: (unknown[] | undefined)[] = []
  const effectFns: ((() => void | (() => void)) | undefined)[] = []
  const cleanups: ((() => void) | undefined)[] = []
  const layoutEffectDeps: (unknown[] | undefined)[] = []
  const layoutEffectFns: ((() => void | (() => void)) | undefined)[] = []
  const layoutCleanups: ((() => void) | undefined)[] = []
  let stateCursor = 0
  let refCursor = 0
  let effectCursor = 0
  let layoutEffectCursor = 0
  let pendingEffects: { idx: number; fn: () => void | (() => void) }[] = []
  let pendingLayoutEffects: { idx: number; fn: () => void | (() => void) }[] = []
  let unmounted = false
  let postUnmountSetStateCalls = 0

  const activate = () => {
    stateCursor = 0
    refCursor = 0
    effectCursor = 0
    layoutEffectCursor = 0
    pendingEffects = []
    pendingLayoutEffects = []
    ;(globalThis as any).__qHooks = {
      platform: 'ios',
      palette,
      drafts: new Map<string, unknown>(),
      canCallEndpoint,
      ...extra,
      useState(init: unknown) {
        const idx = stateCursor++
        if (!(idx in states)) states[idx] = typeof init === 'function' ? (init as () => unknown)() : init
        const set = (next: unknown) => {
          if (unmounted) postUnmountSetStateCalls += 1
          states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next
        }
        return [states[idx], set]
      },
      useRef(init: unknown) {
        const idx = refCursor++
        if (!(idx in refs)) refs[idx] = { current: init }
        return refs[idx]
      },
      useEffect(fn: () => void | (() => void), deps?: unknown[]) {
        const idx = effectCursor++
        effectFns[idx] = fn
        const prev = effectDeps[idx]
        const changed = deps === undefined || prev === undefined || deps.length !== prev.length || deps.some((d, i) => !Object.is(d, prev[i]))
        if (changed) {
          effectDeps[idx] = deps
          pendingEffects.push({ idx, fn })
        }
      },
      useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
        const idx = layoutEffectCursor++
        layoutEffectFns[idx] = fn
        const prev = layoutEffectDeps[idx]
        const changed = deps === undefined || prev === undefined || deps.length !== prev.length || deps.some((d, i) => !Object.is(d, prev[i]))
        if (changed) {
          layoutEffectDeps[idx] = deps
          pendingLayoutEffects.push({ idx, fn })
        }
      },
    }
  }

  const flushLayoutEffects = () => {
    const queue = pendingLayoutEffects
    pendingLayoutEffects = []
    for (const { idx, fn } of queue) {
      layoutCleanups[idx]?.()
      const cleanup = fn()
      layoutCleanups[idx] = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  const flushEffects = () => {
    flushLayoutEffects()
    const queue = pendingEffects
    pendingEffects = []
    for (const { idx, fn } of queue) {
      cleanups[idx]?.()
      const cleanup = fn()
      cleanups[idx] = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  const replayEffects = () => {
    for (let i = 0; i < layoutCleanups.length; i++) {
      layoutCleanups[i]?.()
      layoutCleanups[i] = undefined
    }
    for (let i = 0; i < cleanups.length; i++) {
      cleanups[i]?.()
      cleanups[i] = undefined
    }
    for (let i = 0; i < layoutEffectFns.length; i++) {
      const fn = layoutEffectFns[i]
      if (!fn) continue
      const cleanup = fn()
      layoutCleanups[i] = typeof cleanup === 'function' ? cleanup : undefined
    }
    for (let i = 0; i < effectFns.length; i++) {
      const fn = effectFns[i]
      if (!fn) continue
      const cleanup = fn()
      cleanups[i] = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  const unmount = () => {
    unmounted = true
    for (let i = 0; i < layoutCleanups.length; i++) {
      layoutCleanups[i]?.()
      layoutCleanups[i] = undefined
    }
    for (let i = 0; i < cleanups.length; i++) {
      cleanups[i]?.()
      cleanups[i] = undefined
    }
  }

  return { activate, flushLayoutEffects, flushEffects, replayEffects, unmount, extra, getPostUnmountSetStateCalls: () => postUnmountSetStateCalls }
}

function mountQuestion(options: {
  question: { id: string; question: string; options?: { label: string }[]; multiSelect?: boolean }
  sessionId: string
  call: (endpoint: string, payload?: unknown) => Promise<unknown>
  readOnly?: boolean
  platform?: string
  canCall?: (endpoint: string, os?: string) => boolean
  drafts?: Map<string, unknown>
}) {
  const drafts = options.drafts ?? new Map<string, unknown>()
  const runner = createHookRunner({
    platform: options.platform ?? 'ios',
    drafts,
    canCallEndpoint: options.canCall ?? canCallEndpoint,
  })
  const render = (override?: Partial<typeof options>, renderOpts?: { flushEffects?: boolean }) => {
    const props = { ...options, ...override }
    runner.activate()
    const tree = QuestionBodyFn({
      question: props.question,
      sessionId: props.sessionId,
      call: props.call,
      readOnly: props.readOnly,
      p: palette,
    })
    runner.flushLayoutEffects()
    if (renderOpts?.flushEffects !== false) runner.flushEffects()
    return tree
  }
  return { render, drafts, flushEffects: runner.flushEffects, replayEffects: runner.replayEffects, unmount: runner.unmount, getPostUnmountSetStateCalls: runner.getPostUnmountSetStateCalls }
}

function mountNeedsYou(options: {
  team: any
  call: (endpoint: string, payload?: unknown) => Promise<unknown>
  refresh?: () => void
  onOpen?: (target: any) => void
  onViewBrowser?: (bot: any) => void
  platform?: string
  canCall?: (endpoint: string, os?: string) => boolean
}) {
  const ctx = {
    team: options.team,
    call: options.call,
    refresh: options.refresh ?? (() => {}),
    computer: { hostDeviceId: 'h1' },
    online: true,
    onFeed: undefined,
  }
  const runner = createHookRunner({
    platform: options.platform ?? 'ios',
    canCallEndpoint: options.canCall ?? canCallEndpoint,
    teamCtx: ctx,
  })
  const render = (nextTeam?: any) => {
    if (nextTeam !== undefined) ctx.team = nextTeam
    runner.activate()
    const tree = NeedsYouFn({
      onOpen: options.onOpen ?? (() => {}),
      onViewBrowser: options.onViewBrowser,
    })
    runner.flushEffects()
    return tree
  }
  return { render, ctx, replayEffects: runner.replayEffects, unmount: runner.unmount }
}

function mountFunctionNode(el: { type: (...a: any[]) => any; props: any }, extra: Record<string, unknown> = {}) {
  const runner = createHookRunner(extra)
  const render = (nextProps?: any) => {
    runner.activate()
    const tree = el.type(nextProps ?? el.props)
    runner.flushEffects()
    return tree
  }
  return { render, replayEffects: runner.replayEffects, unmount: runner.unmount, getPostUnmountSetStateCalls: runner.getPostUnmountSetStateCalls }
}

function expandShallow(node: any): any {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expandShallow)
  if (typeof node.type === 'function') return expandShallow(node.type(node.props))
  if (node.props?.children !== undefined) {
    return { ...node, props: { ...node.props, children: expandShallow(node.props.children) } }
  }
  return node
}

test('QuestionBody dismiss calls dismiss-question, clears local + stored drafts, disables controls, and guards double-tap', async () => {
  const calls: { endpoint: string; payload: unknown }[] = []
  let release: (() => void) | undefined
  const drafts = new Map<string, unknown>([
    ['question:s1:q1/custom', 'draft text'],
    ['question:s1:q1/picked', new Set(['A'])],
    ['question:s2:q2/custom', 'keep other session'],
  ])
  const mounted = mountQuestion({
    question: { id: 'q1', question: 'Pick all', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
    sessionId: 's1',
    drafts,
    call: async (endpoint, payload) => {
      calls.push({ endpoint, payload })
      await new Promise<void>(resolve => { release = resolve })
    },
  })

  const tree = mounted.render()
  const dismissBtn = findNodes(tree, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
  assert.ok(dismissBtn, 'Dismiss button renders when dismiss-question is allowed')

  // Tapping twice while in flight only fires one RPC (busyRef guard).
  dismissBtn.props.onPress()
  dismissBtn.props.onPress()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { endpoint: 'dismiss-question', payload: { sessionId: 's1', questionId: 'q1' } })

  release!()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual([...drafts.keys()], ['question:s2:q2/custom'], 'dismissing clears only this question drafts')

  // After dismiss resolves, in-memory input/selection are cleared and Submit/Dismiss stay disabled.
  const afterDismiss = mounted.render()
  const inputAfter = findNodes(afterDismiss, n => n.type === 'TextInput')[0]
  const submitAfter = findNodes(afterDismiss, n => n.type === 'DeepViewButton' && n.props?.label === 'Submit')[0]
  const dismissAfter = findNodes(afterDismiss, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
  assert.equal(inputAfter.props.value, '')
  assert.equal(inputAfter.props.editable, false)
  assert.equal(submitAfter.props.disabled, true)
  assert.equal(dismissAfter.props.disabled, true)

  // Clicking Submit or Dismiss again while settled does not fire another RPC.
  submitAfter.props.onPress()
  dismissAfter.props.onPress()
  assert.equal(calls.length, 1)

  // A new question id on the same instance is interactive again.
  const nextQuestion = mounted.render({
    question: { id: 'q-next', question: 'Next?', multiSelect: true, options: [{ label: 'X' }] },
  })
  const nextDismiss = findNodes(nextQuestion, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
  assert.equal(nextDismiss.props.disabled, false)
})

test('QuestionBody dismiss failure surfaces inline error, resets busyRef, and allows retry', async () => {
  let attempt = 0
  const failing = mountQuestion({
    question: { id: 'q2', question: 'Pick one', multiSelect: true, options: [{ label: 'A' }] },
    sessionId: 's2',
    call: async () => {
      attempt += 1
      if (attempt === 1) throw new Error('Host unreachable')
      return true
    },
  })
  const failTree = failing.render()
  const failDismiss = findNodes(failTree, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
  assert.ok(failDismiss)

  failDismiss.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))

  const afterFail = failing.render()
  const alert = findNodes(afterFail, n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]
  assert.equal(alert?.props?.children, 'Host unreachable')

  // Verify busyRef and disabled were reset by retrying Dismiss and asserting the 2nd RPC fires.
  const retryDismiss = findNodes(afterFail, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
  assert.equal(retryDismiss.props.disabled, false)
  retryDismiss.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(attempt, 2, 'second Dismiss press fires after prior failure')
})

test('QuestionBody hides Dismiss when canCallEndpoint("dismiss-question", Platform.OS) is false', () => {
  const mounted = mountQuestion({
    question: { id: 'q1', question: 'Continue?', options: [{ label: 'Yes' }] },
    sessionId: 's1',
    call: async () => {},
    canCall: (endpoint) => endpoint !== 'dismiss-question',
  })
  const tree = mounted.render()
  const dismissButtons = findNodes(tree, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')
  assert.equal(dismissButtons.length, 0)
})

test('QuestionBody disables Dismiss and Submit when readOnly is true', () => {
  const calls: string[] = []
  const mounted = mountQuestion({
    question: { id: 'q1', question: 'Continue?', multiSelect: true, options: [{ label: 'Yes' }] },
    sessionId: 's1',
    readOnly: true,
    call: async (endpoint) => { calls.push(endpoint) },
  })
  const tree = mounted.render()
  const dismissBtn = findNodes(tree, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
  const submitBtn = findNodes(tree, n => n.type === 'DeepViewButton' && n.props?.label === 'Submit')[0]
  assert.equal(dismissBtn.props.disabled, true)
  assert.equal(submitBtn.props.disabled, true)
  dismissBtn.props.onPress()
  submitBtn.props.onPress()
  assert.equal(calls.length, 0)
  mounted.unmount()
})

test('NeedsYou single-card blocked dismiss scopes errors to (row.key, row.at)', async () => {
  const calls: { endpoint: string; payload: unknown }[] = []
  const bot = { id: 'b1', name: 'Alpha', blocked: { at: 1000, summary: 'Rate limited' } }
  const team = {
    bots: [bot],
    rooms: [],
    inbox: {
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', botId: 'b1', at: 1000, summary: 'Rate limited' },
      ],
    },
  }
  const screen = mountNeedsYou({
    team,
    call: async (endpoint, payload) => {
      calls.push({ endpoint, payload })
      throw new Error('Opened in another window')
    },
  })
  const tree = screen.render()
  try {
    const list = findNodes(tree, n => n.type === 'SectionList')[0]
    const row = list.props.sections[0].data[0]
    const cardTree = list.props.renderItem({ item: row })
    const itemBodyEl = findNodes(cardTree, n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    assert.ok(itemBodyEl, 'ItemBody renders inside NeedsYou card')

    const itemBody = mountFunctionNode(itemBodyEl)
    const rendered1 = expandShallow(itemBody.render())
    const dismissPress = findNodes(rendered1, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss').length > 0)[0]
    assert.ok(dismissPress, 'blocked card renders Dismiss button')

    dismissPress.props.onPress()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(calls, [{ endpoint: 'dismiss-blocked', payload: { botId: 'b1', at: 1000 } }])

    const afterErr = expandShallow(itemBody.render())
    const alert1 = findNodes(afterErr, n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]
    assert.equal(alert1?.props?.children, 'Opened in another window')

    // Newer blocked notice on the same bot key clears the stale error immediately.
    const newerRow = { ...row, at: 2000, summary: 'New error' }
    const afterNewNotice = expandShallow(itemBody.render({ ...itemBodyEl.props, row: newerRow }))
    const alertsAfter = findNodes(afterNewNotice, n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')
    assert.equal(alertsAfter.length, 0, 'stale error must not render on newer notice with same row.key')
  } finally {
    screen.unmount()
  }
})

test('NeedsYou bulk Dismiss all guards double-tap and clears error on settlement, filter change, or target removal', async () => {
  const calls: { endpoint: string; payload: unknown }[] = []
  let rejectBulk: ((err: Error) => void) | undefined
  const makeTeam = (at1: number, at2: number) => ({
    bots: [
      { id: 'b1', name: 'Alpha', blocked: { at: at1, summary: 'Err 1' } },
      { id: 'b2', name: 'Beta', blocked: { at: at2, summary: 'Err 2' } },
    ],
    rooms: [],
    inbox: {
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', botId: 'b1', at: at1, summary: 'Err 1' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', botId: 'b2', at: at2, summary: 'Err 2' },
      ],
    },
  })

  const screen = mountNeedsYou({
    team: makeTeam(100, 200),
    call: async (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'dismiss-blocked') {
        await new Promise<void>((_, reject) => { rejectBulk = reject })
      }
      return true
    },
  })

  const getFixHeader = (tree: any) => {
    const list = findNodes(tree, n => n.type === 'SectionList')[0]
    const fixSection = list.props.sections.find((s: any) => s.group === 'fix')
    return fixSection ? list.props.renderSectionHeader({ section: fixSection }) : null
  }

  try {
    const tree1 = screen.render()
    const header1 = getFixHeader(tree1)
    const dismissAllBtn = findNodes(header1, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    assert.ok(dismissAllBtn, 'Dismiss all renders for >= 2 active blocked items')

    // Double-tap while in flight only fires one dismiss-blocked RPC (dismissingAllRef guard).
    dismissAllBtn.props.onPress()
    dismissAllBtn.props.onPress()
    await Promise.resolve()
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], {
      endpoint: 'dismiss-blocked',
      payload: { items: [{ botId: 'b1', at: 100 }, { botId: 'b2', at: 200 }] },
    })

    rejectBulk!(new Error('Not connected to the computer yet.'))
    await new Promise(resolve => setTimeout(resolve, 10))

    const headerAfterFail = getFixHeader(screen.render())
    const alertAfterFail = findNodes(headerAfterFail, n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]
    assert.equal(alertAfterFail?.props?.children, 'Not connected to the computer yet.')

    // Switching source filter pill clears dismissAllError.
    const pillsTree = screen.render()
    const alphaPill = findNodes(pillsTree, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Alpha').length > 0)[0]
    assert.ok(alphaPill)
    alphaPill.props.onPress()
    const headerAfterFilter = getFixHeader(screen.render())
    assert.equal(findNodes(headerAfterFilter, n => n.type === 'Text' && n.props?.accessibilityRole === 'alert').length, 0)

    // Switch back to All, trigger failure again, then verify new blocked notices do not resurrect the old error.
    const allPill = findNodes(screen.render(), n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'All').length > 0)[0]
    allPill.props.onPress()
    const header2 = getFixHeader(screen.render())
    const dismissAllBtn2 = findNodes(header2, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    dismissAllBtn2.props.onPress()
    await Promise.resolve()
    rejectBulk!(new Error('Offline'))
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(findNodes(getFixHeader(screen.render()), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]?.props?.children, 'Offline')

    // Replace with newer blocked items (different `at`): error is dropped and does not reappear.
    const headerNewItems = getFixHeader(screen.render(makeTeam(300, 400)))
    assert.equal(findNodes(headerNewItems, n => n.type === 'Text' && n.props?.accessibilityRole === 'alert').length, 0)

    // In-flight failure after switching source filter must not write a stale error that appears on switch-back.
    const dismissAllBtn3 = findNodes(headerNewItems, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    assert.ok(dismissAllBtn3)
    dismissAllBtn3.props.onPress()
    await Promise.resolve()
    const alphaPill2 = findNodes(screen.render(makeTeam(300, 400)), n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Alpha').length > 0)[0]
    alphaPill2.props.onPress()
    screen.render(makeTeam(300, 400))
    rejectBulk!(new Error('Stale in-flight failure'))
    await new Promise(resolve => setTimeout(resolve, 10))
    const allPill2 = findNodes(screen.render(makeTeam(300, 400)), n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'All').length > 0)[0]
    allPill2.props.onPress()
    const headerSwitchedBack = getFixHeader(screen.render(makeTeam(300, 400)))
    assert.equal(findNodes(headerSwitchedBack, n => n.type === 'Text' && n.props?.accessibilityRole === 'alert').length, 0)
  } finally {
    screen.unmount()
  }
})

test('NeedsYou forwards onViewBrowser to HandoffBody and keeps goal/model rows on Open in chat fallback', () => {
  const viewedBots: any[] = []
  const openedTargets: any[] = []
  const bot = { id: 'b1', name: 'BrowserBot' }
  const team = {
    bots: [bot],
    rooms: [{ id: 'r1', name: 'Ops' }],
    browserHolds: { b1: { callId: 'c1', reason: 'Login required', note: 'Sign in' } },
    inbox: {
      items: [
        { id: 'handoff:b1', kind: 'handoff', group: 'decide', botId: 'b1', at: 100, summary: 'Login required' },
        { id: 'goal:r1', kind: 'goal', group: 'decide', roomId: 'r1', at: 200, summary: 'Goal needs review' },
        { id: 'model:b1', kind: 'model', group: 'fix', botId: 'b1', at: 300, summary: 'Model unavailable' },
      ],
    },
  }
  const screen = mountNeedsYou({
    team,
    call: async () => true,
    onOpen: target => openedTargets.push(target),
    onViewBrowser: b => viewedBots.push(b),
  })
  try {
    const tree = screen.render()
    const list = findNodes(tree, n => n.type === 'SectionList')[0]
    const allRows = list.props.sections.flatMap((s: any) => s.data)

    // 1. Browser handoff row forwards onView -> onViewBrowser(bot).
    const handoffRow = allRows.find((r: any) => r.kind === 'handoff')
    const handoffItemBody = findNodes(list.props.renderItem({ item: handoffRow }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const handoffRendered = mountFunctionNode(handoffItemBody).render()
    const handoffBodyNode = findNodes(handoffRendered, n => typeof n.type === 'function' && n.type.name === 'HandoffBody')[0]
    assert.ok(handoffBodyNode?.props?.onView, 'HandoffBody receives onView callback from NeedsYou')
    const handoffBodyTree = mountFunctionNode(handoffBodyNode).render()
    const viewBtn = findNodes(handoffBodyTree, n => n.type === 'DeepViewButton' && n.props?.label === 'View')[0]
    assert.ok(viewBtn, 'HandoffBody renders View button label (not Card)')
    assert.equal(findNodes(handoffBodyTree, n => n.type === 'DeepViewButton' && n.props?.label === 'Card').length, 0)
    viewBtn.props.onPress()
    assert.deepEqual(viewedBots, [bot])

    // 2. Goal and model rows render CompactAction with Open in chat fallback and invoke onOpen.
    for (const kind of ['goal', 'model'] as const) {
      const row = allRows.find((r: any) => r.kind === kind)
      assert.ok(row, `${kind} row present`)
      const itemBody = findNodes(list.props.renderItem({ item: row }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
      const rendered = expandShallow(mountFunctionNode(itemBody).render())
      const openBtn = findNodes(rendered, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Open in chat').length > 0)[0]
      assert.ok(openBtn, `${kind} row renders Open in chat fallback`)
      openBtn.props.onPress()
    }
    assert.equal(openedTargets.length, 2)
  } finally {
    screen.unmount()
  }
})

test('NeedsYou enforces mutual exclusion between Dismiss all and single-card actions, preserves busy across remount, respects readOnly, and suppresses unmounted haptics', async () => {
  const calls: { endpoint: string; payload: unknown }[] = []
  const haptics: string[] = []
  ;(globalThis as any).__qHaptics = haptics
  let releaseRpc: (() => void) | undefined
  let rejectRpc: ((err: Error) => void) | undefined
  const team = {
    bots: [
      { id: 'b1', name: 'Alpha', blocked: { at: 100, summary: 'Err 1' } },
      { id: 'b2', name: 'Beta', blocked: { at: 200, summary: 'Err 2' } },
    ],
    rooms: [{ id: 'r1', name: 'Ops' }],
    inbox: {
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', botId: 'b1', at: 100, summary: 'Err 1' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', botId: 'b2', at: 200, summary: 'Err 2' },
        { id: 'room-paused:r1', kind: 'room-paused', group: 'fix', roomId: 'r1', at: 300, summary: 'Paused' },
      ],
    },
  }
  const screen = mountNeedsYou({
    team,
    call: async (endpoint, payload) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'resume-room-pause') return true
      await new Promise<void>((resolve, reject) => {
        releaseRpc = resolve
        rejectRpc = reject
      })
      return true
    },
  })

  const getFixSection = (tree: any) => {
    const list = findNodes(tree, n => n.type === 'SectionList')[0]
    return { list, fix: list.props.sections.find((s: any) => s.group === 'fix') }
  }

  try {
    // 1. While Dismiss all is in flight, per-card Retry/Dismiss are disabled and blocked.
    const { list: list1, fix: fix1 } = getFixSection(screen.render())
    const header1 = list1.props.renderSectionHeader({ section: fix1 })
    const dismissAll1 = findNodes(header1, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    dismissAll1.props.onPress()
    await Promise.resolve()
    assert.equal(calls.length, 1)

    const { list: listDuringBulk, fix: fixDuringBulk } = getFixSection(screen.render())
    const b1Row = fixDuringBulk.data.find((r: any) => r.botId === 'b1')
    const b1ItemEl = findNodes(listDuringBulk.props.renderItem({ item: b1Row }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const b1Body = mountFunctionNode(b1ItemEl)
    const b1Tree = expandShallow(b1Body.render())
    const retryBtn = findNodes(b1Tree, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Retry').length > 0)[0]
    const dismissBtn = findNodes(b1Tree, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss').length > 0)[0]
    assert.equal(retryBtn.props.disabled, true, 'Retry is disabled while Dismiss all is in flight')
    assert.equal(dismissBtn.props.disabled, true, 'Dismiss is disabled while Dismiss all is in flight')
    retryBtn.props.onPress()
    assert.equal(calls.length, 1, 'Retry does not fire concurrently with Dismiss all')

    // Reject Dismiss all to create dismissAllError, then settle unrelated room-paused row: error must remain.
    rejectRpc!(new Error('Timeout'))
    await new Promise(resolve => setTimeout(resolve, 10))
    const { list: listAfterErr, fix: fixAfterErr } = getFixSection(screen.render())
    assert.equal(
      findNodes(listAfterErr.props.renderSectionHeader({ section: fixAfterErr }), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]?.props?.children,
      'Timeout',
    )

    const roomRow = fixAfterErr.data.find((r: any) => r.kind === 'room-paused')
    const roomItemEl = findNodes(listAfterErr.props.renderItem({ item: roomRow }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const roomBody = mountFunctionNode(roomItemEl)
    const continueBtn = findNodes(expandShallow(roomBody.render()), n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Continue').length > 0)[0]
    continueBtn.props.onPress()
    await new Promise(resolve => setTimeout(resolve, 10))
    const { list: listAfterRoom, fix: fixAfterRoom } = getFixSection(screen.render())
    assert.equal(
      findNodes(listAfterRoom.props.renderSectionHeader({ section: fixAfterRoom }), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]?.props?.children,
      'Timeout',
      'settling an unrelated room-paused item must not clear dismissAllError',
    )
    roomBody.unmount()

    // Settling b1 via Retry (resume) must not clear dismissAllError for the failed batch.
    b1Body.unmount()
    const b1RetryEl = findNodes(listAfterRoom.props.renderItem({ item: b1Row }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const b1RetryBody = mountFunctionNode(b1RetryEl)
    const b1RetryAfterErr = findNodes(expandShallow(b1RetryBody.render()), n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Retry').length > 0)[0]
    assert.equal(b1RetryAfterErr.props.disabled, false, 'Retry is re-enabled after Dismiss all fails')
    const callsBeforeRetry = calls.length
    b1RetryAfterErr.props.onPress()
    await Promise.resolve()
    assert.equal(calls.length, callsBeforeRetry + 1, 'Retry fires resume RPC after Dismiss all fails')
    assert.equal(calls.at(-1)?.endpoint, 'resume')
    releaseRpc!()
    await new Promise(resolve => setTimeout(resolve, 10))
    const { list: listAfterRetry, fix: fixAfterRetry } = getFixSection(screen.render())
    assert.equal(
      findNodes(listAfterRetry.props.renderSectionHeader({ section: fixAfterRetry }), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]?.props?.children,
      'Timeout',
      'settling one target via Retry must not clear dismissAllError for remaining failed targets',
    )
    b1RetryBody.unmount()

    // 2. While single-card Dismiss is in flight, Dismiss all is disabled and a remounted ItemBody stays busy.
    const b1FreshEl = findNodes(listAfterRetry.props.renderItem({ item: b1Row }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const b1Fresh = mountFunctionNode(b1FreshEl)
    const b1Dismiss = findNodes(expandShallow(b1Fresh.render()), n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss').length > 0)[0]
    const callsBeforeSingle = calls.length
    b1Dismiss.props.onPress()
    await Promise.resolve()
    assert.equal(calls.length, callsBeforeSingle + 1)

    const { list: listDuringSingle, fix: fixDuringSingle } = getFixSection(screen.render())
    const headerDuringSingle = listDuringSingle.props.renderSectionHeader({ section: fixDuringSingle })
    const dismissAllDuringSingle = findNodes(headerDuringSingle, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    assert.equal(dismissAllDuringSingle.props.disabled, true, 'Dismiss all is disabled while a blocked card is busy')
    dismissAllDuringSingle.props.onPress()
    assert.equal(calls.length, callsBeforeSingle + 1, 'Dismiss all does not fire while a blocked card is busy')

    // Unmount and remount ItemBody while RPC is still in flight: stays disabled and does not fire haptics on resolve after unmount.
    b1Fresh.unmount()
    const b1RemountedEl = findNodes(listDuringSingle.props.renderItem({ item: b1Row }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const b1Remounted = mountFunctionNode(b1RemountedEl)
    const b1RemountedRetry = findNodes(expandShallow(b1Remounted.render()), n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Retry').length > 0)[0]
    assert.equal(b1RemountedRetry.props.disabled, true, 'remounted ItemBody remains disabled while in-flight RPC is pending')
    b1Remounted.unmount()

    const hapticsBefore = haptics.length
    releaseRpc!()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(haptics.length, hapticsBefore, 'unmounted ItemBody does not trigger success haptics on resolve')

    // After b1 single-card Dismiss settles, b2 is still unresolved so dismissAllError remains visible; settling b2 clears it.
    const { list: listAfterB1Dismiss, fix: fixAfterB1Dismiss } = getFixSection(screen.render())
    assert.equal(
      findNodes(listAfterB1Dismiss.props.renderSectionHeader({ section: fixAfterB1Dismiss }), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]?.props?.children,
      'Timeout',
      'settling only b1 via Dismiss keeps dismissAllError visible for remaining target b2',
    )
    const b2Row = fixAfterB1Dismiss.data.find((r: any) => r.botId === 'b2')
    const b2El = findNodes(listAfterB1Dismiss.props.renderItem({ item: b2Row }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const b2Body = mountFunctionNode(b2El)
    const b2Dismiss = findNodes(expandShallow(b2Body.render()), n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss').length > 0)[0]
    b2Dismiss.props.onPress()
    await Promise.resolve()
    releaseRpc!()
    await new Promise(resolve => setTimeout(resolve, 10))
    b2Body.unmount()
    const { list: listAfterB2Dismiss, fix: fixAfterB2Dismiss } = getFixSection(screen.render())
    assert.equal(
      findNodes(listAfterB2Dismiss.props.renderSectionHeader({ section: fixAfterB2Dismiss }), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert').length,
      0,
      'settling the last failed target clears dismissAllError',
    )

    // 3. When team.readOnly is set, Dismiss all and single-card Retry/Dismiss are disabled.
    const { list: listRo, fix: fixRo } = getFixSection(screen.render({ ...team, readOnly: 'Open in another window' }))
    const headerRo = listRo.props.renderSectionHeader({ section: fixRo })
    const dismissAllRo = findNodes(headerRo, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    assert.equal(dismissAllRo.props.disabled, true, 'Dismiss all is disabled in readOnly mode')
    const b1RoEl = findNodes(listRo.props.renderItem({ item: b1Row }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const b1RoBody = mountFunctionNode(b1RoEl)
    const b1RoTree = expandShallow(b1RoBody.render())
    const b1RoDismiss = findNodes(b1RoTree, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss').length > 0)[0]
    assert.equal(b1RoDismiss.props.disabled, true, 'single-card Dismiss is disabled in readOnly mode')
    b1RoBody.unmount()
  } finally {
    delete (globalThis as any).__qHaptics
    screen.unmount()
  }
})

test('NeedsYou dismissAllBlocked omits non-finite item.at while preserving finite timestamps', async () => {
  const calls: { endpoint: string; payload: unknown }[] = []
  const team = {
    bots: [
      { id: 'b1', name: 'Bot1', blocked: { code: 'e', at: 100 } },
      { id: 'b2', name: 'Bot2', blocked: { code: 'e', at: 200 } },
    ],
    rooms: [],
    inbox: {
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', botId: 'b1', at: 100, summary: 'Err 1' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', botId: 'b2', at: 200, summary: 'Err 2' },
      ],
    },
  }
  const screen = mountNeedsYou({
    team,
    call: async (endpoint, payload) => {
      calls.push({ endpoint, payload })
      return { dismissed: ['b1', 'b2'] }
    },
  })
  try {
    const tree = screen.render()
    const list = findNodes(tree, n => n.type === 'SectionList')[0]
    const fixSection = list.props.sections.find((s: any) => s.group === 'fix')
    const sectionWithNonFinite = {
      ...fixSection,
      data: [
        { ...fixSection.data[0], at: Number.NaN },
        { ...fixSection.data[1], at: 200 },
      ],
    }
    const headerTree = list.props.renderSectionHeader({ section: sectionWithNonFinite })
    const dismissAllBtn = findNodes(headerTree, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    assert.ok(dismissAllBtn, 'Dismiss all button renders')
    dismissAllBtn.props.onPress()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], {
      endpoint: 'dismiss-blocked',
      payload: { items: [{ botId: 'b1' }, { botId: 'b2', at: 200 }] },
    })
  } finally {
    screen.unmount()
  }
})

test('NeedsYou dismissAllBlocked chunks >200 blocked items into 200-item batches and handles partial failure', async () => {
  const batches: { botId: string; at?: number }[][] = []
  let failSecondBatch = false
  let refreshes = 0
  const count = 205
  const bots = Array.from({ length: count }, (_, i) => ({
    id: `b${i}`,
    name: `Bot${i}`,
    blocked: { code: 'e', at: 1000 + i },
  }))
  const inboxItems = bots.map(b => ({
    id: `blocked:${b.id}`,
    kind: 'blocked',
    group: 'fix',
    botId: b.id,
    at: b.blocked.at,
    summary: `Err ${b.id}`,
  }))
  const team = { bots, rooms: [], inbox: { items: inboxItems } }
  const screen = mountNeedsYou({
    team,
    refresh: () => { refreshes += 1 },
    call: async (endpoint, payload) => {
      assert.equal(endpoint, 'dismiss-blocked')
      const items = (payload as { items: { botId: string; at?: number }[] }).items
      batches.push(items)
      if (failSecondBatch && batches.length === 2) {
        throw new Error('Batch 2 failed')
      }
      return { dismissed: items.map(item => item.botId) }
    },
  })
  try {
    const pressDismissAll = () => {
      const tree = screen.render()
      const list = findNodes(tree, n => n.type === 'SectionList')[0]
      const fixSection = list.props.sections.find((s: any) => s.group === 'fix')
      const headerTree = list.props.renderSectionHeader({ section: fixSection })
      const dismissAllBtn = findNodes(headerTree, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
      assert.ok(dismissAllBtn, 'Dismiss all button renders')
      dismissAllBtn.props.onPress()
    }

    // 1. All chunks succeed: 205 items -> 200 + 5.
    screen.render()
    refreshes = 0
    pressDismissAll()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(batches.length, 2)
    assert.equal(batches[0].length, 200)
    assert.equal(batches[1].length, 5)
    assert.equal(batches[0][0].botId, 'b0')
    assert.equal(batches[1][0].botId, 'b200')
    assert.equal(refreshes, 1)

    // 2. Partial failure: chunk 1 succeeds, chunk 2 throws -> refresh() still runs for chunk 1 and error shows.
    batches.length = 0
    refreshes = 0
    failSecondBatch = true
    pressDismissAll()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(batches.length, 2)
    assert.equal(refreshes, 1, 'refresh runs when earlier chunk succeeded before later chunk failed')
    const treeAfterFail = screen.render()
    const listAfterFail = findNodes(treeAfterFail, n => n.type === 'SectionList')[0]
    const fixAfterFail = listAfterFail.props.sections.find((s: any) => s.group === 'fix')
    const alertNode = findNodes(listAfterFail.props.renderSectionHeader({ section: fixAfterFail }), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]
    assert.equal(alertNode?.props?.children, 'Batch 2 failed')

    // When the remaining 5 items (b200..b204) are gone from the inbox, dismissAllError clears even if b0..b199 still exist.
    const teamOnlyFirstChunk = {
      bots: bots.slice(0, 200),
      rooms: [],
      inbox: { items: inboxItems.slice(0, 200) },
    }
    const treeOnlyFirst = screen.render(teamOnlyFirstChunk)
    const listOnlyFirst = findNodes(treeOnlyFirst, n => n.type === 'SectionList')[0]
    const fixOnlyFirst = listOnlyFirst.props.sections.find((s: any) => s.group === 'fix')
    assert.equal(
      findNodes(listOnlyFirst.props.renderSectionHeader({ section: fixOnlyFirst }), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert').length,
      0,
      'dismissAllError targets only the failed second chunk and clears once those items leave the inbox',
    )
  } finally {
    screen.unmount()
  }
})

test('ShellB NeedsSheet nests NeedsStack for BotBrowser and ApprovalBody keeps Reject / Allow once only', () => {
  const shellB = read('../../nav/ShellB.tsx')
  const needsSlice = shellB.slice(
    shellB.indexOf('const NeedsStack = createNativeStackNavigator()'),
    shellB.indexOf('const SettingsStack = createNativeStackNavigator()'),
  )
  assert.match(needsSlice, /NeedsStack\.Navigator/)
  assert.match(needsSlice, /NeedsStack\.Screen name="NeedsHome"/)
  assert.match(needsSlice, /NeedsStack\.Screen name="BotBrowser"/)
  assert.match(needsSlice, /navigation\.getParent\(\)\?\.goBack\(\)/)
  assert.match(needsSlice, /pushingBrowserRef/)
  assert.match(needsSlice, /topRoute\?\.name === 'BotBrowser'/)
  assert.match(needsSlice, /navigation\.push\('BotBrowser', \{ bot \}\)/)
  assert.match(needsSlice, /onViewBrowser=\{onViewBrowser\}/)

  const pendingCards = read('./pending-cards.tsx')
  const approvalBody = pendingCards.slice(
    pendingCards.indexOf('export function ApprovalBody'),
    pendingCards.indexOf('export function ComputerAskBody'),
  )
  assert.doesNotMatch(approvalBody, /Always allow|choice:\s*'always'|answer\('always'\)/)
  assert.match(approvalBody, /label=\{t\('Reject'\)\}/)
  assert.match(approvalBody, /label=\{t\('Allow once'\)\}/)
})

test('BotBrowser enforces team.readOnly on action buttons and surfaces non-canceled write errors', () => {
  const manage = read('../manage.tsx')
  const botBrowser = manage.slice(manage.indexOf('export function BotBrowser('))
  assert.match(botBrowser, /const readOnly = Boolean\(team\?\.readOnly\)/)
  assert.match(botBrowser, /if \(busyRef\.current \|\| readOnly\) return/)
  assert.doesNotMatch(botBrowser, /\.catch\(\(\) => \{\}\)/)
  assert.match(botBrowser, /err\?\.code === 'unlock\/canceled'/)
  assert.match(botBrowser, /const actionScope = `\$\{bot\.id\}:\$\{hold\?\.callId \?\? ''\}`/)
  assert.match(botBrowser, /useEffect\(\(\) => \{\s*actionSeqRef\.current \+= 1\s*setActionError\(null\)\s*\}, \[actionScope\]\)/)
  assert.match(botBrowser, /const seq = \+\+actionSeqRef\.current/)
  assert.match(botBrowser, /actionSeqRef\.current !== seq/)
  assert.match(botBrowser, /if \(actionSeqRef\.current === seq\) pollerRef\.current\?\.trigger\(\)/)
  assert.match(botBrowser, /const visibleActionError = actionError\?\.scope === actionScope \? actionError\.message : null/)
  assert.match(botBrowser, /accessibilityRole="alert"[^>]*>\{visibleActionError\}/)
  for (const label of ['Done', 'Skip', 'Give back', 'Take over', 'Stop']) {
    assert.match(
      botBrowser,
      new RegExp(`label=\\{t\\('${label}'\\)\\} disabled=\\{disabled\\}`),
      `BotBrowser ${label} button must receive disabled={disabled}`,
    )
  }
})

test('PendingTailCard forwards readOnly to all mutating card bodies and ApprovalBody surfaces read-only errors', async () => {
  const calls: string[] = []
  let viewed = 0
  const call = async (endpoint: string) => { calls.push(endpoint); return true }
  const specs: { label: string; spec: any; expectButtonsDisabled: string[] }[] = [
    {
      label: 'approval',
      spec: { kind: 'approval', approval: { id: 'a1', tool: 'Bash', reason: 'Run cmd', answerable: true } },
      expectButtonsDisabled: ['Reject', 'Allow once'],
    },
    {
      label: 'secret',
      spec: { kind: 'secret', botName: 'Alpha', secret: { id: 'sec1', kind: 'allow', name: 'API_KEY', purpose: 'Call API' } },
      expectButtonsDisabled: ['Cancel', 'Allow'],
    },
    {
      label: 'handoff',
      spec: { kind: 'handoff', botId: 'b1', handoff: { callId: 'c1', reason: 'Sign in' } },
      expectButtonsDisabled: ['Skip', 'Done'],
    },
    {
      label: 'learning',
      spec: { kind: 'learning', proposal: { id: 'l1', kind: 'skill', action: 'create', name: 'helper', content: 'line1' } },
      expectButtonsDisabled: ['Decline', 'Approve'],
    },
    {
      label: 'computer-ask',
      spec: { kind: 'computer-ask', ask: { id: 'ca1', botId: 'b1', botName: 'Alpha', appName: 'Safari' } },
      expectButtonsDisabled: ['Deny', 'This time', 'Always'],
    },
    {
      label: 'mail',
      spec: { kind: 'mail', request: { id: 'm1', to: 'a@b.com', subject: 'Hi', body: 'Hello' } },
      expectButtonsDisabled: ['Discard', 'Send'],
    },
    {
      label: 'connector',
      spec: { kind: 'connector', botName: 'Alpha', request: { id: 'cn1', connectorId: 'slack', name: 'Slack' } },
      expectButtonsDisabled: ['Dismiss'],
    },
  ]

  for (const entry of specs) {
    const tail = mountFunctionNode({
      type: PendingTailCardFn,
      props: { spec: entry.spec, p: palette, readOnly: true, onViewBrowser: () => { viewed += 1 }, call },
    })
    const cardTree = tail.render()
    const bodyEl = findNodes(cardTree, n => typeof n.type === 'function')[0]
    assert.ok(bodyEl, `${entry.label} renders body inside DeepViewCard`)
    assert.equal(bodyEl.props.readOnly, true, `${entry.label} receives readOnly=true`)
    const body = mountFunctionNode(bodyEl)
    const bodyTree = body.render()
    for (const btnLabel of entry.expectButtonsDisabled) {
      const btn = findNodes(bodyTree, n => n.type === 'DeepViewButton' && n.props?.label === btnLabel)[0]
      assert.ok(btn, `${entry.label} renders ${btnLabel}`)
      assert.equal(btn.props.disabled, true, `${entry.label} ${btnLabel} is disabled in readOnly mode`)
      btn.props.onPress()
    }
    if (entry.label === 'handoff') {
      const viewBtn = findNodes(bodyTree, n => n.type === 'DeepViewButton' && n.props?.label === 'View')[0]
      assert.ok(viewBtn, 'handoff View button still renders in readOnly mode')
      assert.notEqual(viewBtn.props.disabled, true, 'handoff View navigation stays enabled in readOnly mode')
      viewBtn.props.onPress()
      assert.equal(viewed, 1)
    }
    body.unmount()
    tail.unmount()
  }

  // ViewCard receives readOnly=true in PendingTailCard.
  const viewTail = mountFunctionNode({
    type: PendingTailCardFn,
    props: { spec: { kind: 'view', sessionId: 's1', view: { id: 'v1', title: 'Form', view: { type: 'stack', children: [] } } }, p: palette, readOnly: true, call },
  })
  const viewCardEl = viewTail.render()
  assert.equal(viewCardEl.type, 'ViewCard')
  assert.equal(viewCardEl.props.readOnly, true, 'PendingTailCard forwards readOnly=true to ViewCard')
  viewTail.unmount()

  // NeedsYou forwards readOnly=true to ViewBlueprintBody.
  const viewInbox = mountNeedsYou({
    team: {
      readOnly: 'Opened in another window',
      bots: [{ id: 'b1', name: 'Alpha', sessionId: 's1' }],
      rooms: [],
      views: { s1: { id: 'v1', title: 'Form', view: { type: 'stack', children: [] } } },
      inbox: {
        items: [{ id: 'view:s1', kind: 'view', group: 'decide', botId: 'b1', sessionId: 's1', at: 100, summary: 'Form' }],
      },
    },
    call,
  })
  try {
    const list = findNodes(viewInbox.render(), n => n.type === 'SectionList')[0]
    const row = list.props.sections[0].data[0]
    const itemBodyEl = findNodes(list.props.renderItem({ item: row }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const itemBody = mountFunctionNode(itemBodyEl)
    const bpEl = findNodes(itemBody.render(), n => n.type === 'ViewBlueprintBody')[0]
    assert.ok(bpEl, 'NeedsYou renders ViewBlueprintBody for view row')
    assert.equal(bpEl.props.readOnly, true, 'NeedsYou forwards readOnly=true to ViewBlueprintBody')
    itemBody.unmount()
  } finally {
    viewInbox.unmount()
  }

  // BtwTailCard disables dismiss and blocks btw-delete in readOnly mode.
  const btwTail = mountFunctionNode({
    type: PendingTailCardFn,
    props: { spec: { kind: 'btw', sessionId: 's1', card: { id: 'btw1', question: 'Quick?', answer: 'Yes' } }, p: palette, readOnly: true, call },
  })
  const btwEl = btwTail.render()
  assert.equal(btwEl.props.readOnly, true)
  const btwMounted = mountFunctionNode(btwEl)
  const btwCard = btwMounted.render()
  assert.equal(btwCard.props.dismissDisabled, true, 'BtwTailCard disables dismiss in readOnly mode')
  btwCard.props.onDismiss()
  btwMounted.unmount()
  btwTail.unmount()
  assert.equal(calls.length, 0, 'no write RPC fires from PendingTailCard in readOnly mode')

  // ApprovalBody surfaces read-only error message instead of misleading "no longer open" copy,
  // while still showing "This approval is no longer open." for bot/stale failures.
  const roApproval = mountFunctionNode({
    type: ApprovalBodyFn,
    props: {
      approval: { id: 'a1', tool: 'Bash', reason: 'Run cmd', answerable: true },
      call: async () => {
        throw Object.assign(new Error('This window is read-only. Close the other DS Bot window to make changes here.'), { code: 'bot/read-only' })
      },
      p: palette,
    },
  })
  const allowBtn = findNodes(roApproval.render(), n => n.type === 'DeepViewButton' && n.props?.label === 'Allow once')[0]
  allowBtn.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))
  const roAlert = findNodes(roApproval.render(), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]
  assert.equal(roAlert?.props?.children, 'This window is read-only. Close the other DS Bot window to make changes here.')
  roApproval.unmount()

  const staleApproval = mountFunctionNode({
    type: ApprovalBodyFn,
    props: {
      approval: { id: 'a2', tool: 'Bash', reason: 'Run cmd', answerable: true },
      call: async () => {
        throw Object.assign(new Error('This approval is no longer open'), { code: 'bot/stale' })
      },
      p: palette,
    },
  })
  const staleBtn = findNodes(staleApproval.render(), n => n.type === 'DeepViewButton' && n.props?.label === 'Allow once')[0]
  staleBtn.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))
  const staleAlert = findNodes(staleApproval.render(), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]
  assert.equal(staleAlert?.props?.children, 'This approval is no longer open.')
  staleApproval.unmount()
})

test('NeedsYou hides Dismiss and Dismiss all on web when canCallEndpoint("dismiss-blocked", Platform.OS) is false', () => {
  const team = {
    bots: [
      { id: 'b1', name: 'Alpha', blocked: { at: 100, summary: 'Err 1' } },
      { id: 'b2', name: 'Beta', blocked: { at: 200, summary: 'Err 2' } },
    ],
    rooms: [],
    inbox: {
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', botId: 'b1', at: 100, summary: 'Err 1' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', botId: 'b2', at: 200, summary: 'Err 2' },
      ],
    },
  }
  const screen = mountNeedsYou({
    team,
    platform: 'web',
    canCall: (endpoint, os) => endpoint !== 'dismiss-blocked' && canCallEndpoint(endpoint, os),
    call: async () => true,
  })
  try {
    const tree = screen.render()
    const list = findNodes(tree, n => n.type === 'SectionList')[0]
    const fixSection = list.props.sections.find((s: any) => s.group === 'fix')
    const header = list.props.renderSectionHeader({ section: fixSection })
    const dismissAllBtns = findNodes(header, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)
    assert.equal(dismissAllBtns.length, 0, 'Dismiss all is hidden when dismiss-blocked is disallowed on web')

    const row = fixSection.data[0]
    const itemBodyEl = findNodes(list.props.renderItem({ item: row }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const itemBody = mountFunctionNode(itemBodyEl, {
      platform: 'web',
      canCallEndpoint: (endpoint: string, os?: string) => endpoint !== 'dismiss-blocked' && canCallEndpoint(endpoint, os),
    })
    const rendered = expandShallow(itemBody.render())
    const dismissBtns = findNodes(rendered, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss').length > 0)
    assert.equal(dismissBtns.length, 0, 'single-card Dismiss is hidden when dismiss-blocked is disallowed on web')
    itemBody.unmount()
  } finally {
    screen.unmount()
  }
})

test('HandoffBody surfaces non-canceled browser-give-back errors, ignores unlock/canceled, scopes by callId, and guards unmount', async () => {
  // 1. Non-canceled error surfaces inline with accessibilityRole="alert", and clears on a new callId.
  let nextErr: Error | null = Object.assign(new Error('This window is read-only.'), { code: 'bot/read-only' })
  const handoffProps: any = {
    handoff: { callId: 'c1', reason: 'Login required' },
    botId: 'b1',
    call: async () => {
      if (nextErr) throw nextErr
      return true
    },
    p: palette,
  }
  const mounted = mountFunctionNode({ type: HandoffBodyFn, props: handoffProps })
  try {
    const doneBtn = findNodes(mounted.render(), n => n.type === 'DeepViewButton' && n.props?.label === 'Done')[0]
    doneBtn.props.onPress()
    await new Promise(resolve => setTimeout(resolve, 10))
    const alert = findNodes(mounted.render(), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]
    assert.equal(alert?.props?.children, 'This window is read-only.')

    // Newer handoff callId hides the stale error from c1.
    handoffProps.handoff = { callId: 'c2', reason: 'Confirm' }
    assert.equal(findNodes(mounted.render(), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert').length, 0)

    // 2. unlock/canceled does not render an alert.
    nextErr = Object.assign(new Error('Unlock canceled'), { code: 'unlock/canceled' })
    const skipBtn = findNodes(mounted.render(), n => n.type === 'DeepViewButton' && n.props?.label === 'Skip')[0]
    skipBtn.props.onPress()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(findNodes(mounted.render(), n => n.type === 'Text' && n.props?.accessibilityRole === 'alert').length, 0)
  } finally {
    mounted.unmount()
  }

  // 3. Unmounting mid-request skips setError and setBusy(false) via mountedRef.
  let rejectInFlight!: (err: Error) => void
  const inflight = mountFunctionNode({
    type: HandoffBodyFn,
    props: {
      handoff: { callId: 'c3', reason: 'Sign in' },
      botId: 'b1',
      call: () => new Promise((_, reject) => { rejectInFlight = reject }),
      p: palette,
    },
  })
  const firstTree = inflight.render()
  const doneInFlight = findNodes(firstTree, n => n.type === 'DeepViewButton' && n.props?.label === 'Done')[0]
  doneInFlight.props.onPress()
  const busyTree = inflight.render()
  const doneBusy = findNodes(busyTree, n => n.type === 'DeepViewButton' && n.props?.label === 'Done')[0]
  assert.equal(doneBusy.props.disabled, true, 'Done is disabled while browser-give-back is in flight')

  inflight.unmount()
  rejectInFlight(new Error('Host offline'))
  await new Promise(resolve => setTimeout(resolve, 10))
  // Verify mountedRef prevented both setError and setBusy(false) after unmount without re-rendering an unmounted instance.
  assert.equal(inflight.getPostUnmountSetStateCalls(), 0, 'setError and setBusy(false) must be skipped after unmount')
})

test('NeedsYou sends finite at including 0 for blocked items in both single Dismiss and Dismiss all', async () => {
  const calls: { endpoint: string; payload: any }[] = []
  const team = {
    bots: [
      { id: 'b1', name: 'Alpha', blocked: { at: 500, summary: 'Err 1' } },
      { id: 'b2', name: 'Beta', blocked: { at: 600, summary: 'Err 2' } },
    ],
    rooms: [],
    inbox: {
      items: [
        // Missing `at` is normalized to 0 by fromInbox; must be sent as `{ at: 0 }` so the host's
        // staleness guard (`bot.blocked.at > 0`) protects newer blocked notices (desktop parity).
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', botId: 'b1', summary: 'Err 1' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', botId: 'b2', at: 600, summary: 'Err 2' },
      ],
    },
  }
  const screen = mountNeedsYou({
    team,
    call: async (endpoint, payload) => {
      calls.push({ endpoint, payload })
      return { dismissed: [] }
    },
  })
  try {
    const list = findNodes(screen.render(), n => n.type === 'SectionList')[0]
    const fixSection = list.props.sections.find((s: any) => s.group === 'fix')
    const b1Row = fixSection.data.find((r: any) => r.botId === 'b1')
    assert.equal(b1Row.at, 0, 'fromInbox normalizes missing at to 0')

    // Single-card Dismiss sends `at: 0` when row.at === 0.
    const itemBodyEl = findNodes(list.props.renderItem({ item: b1Row }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const itemBody = mountFunctionNode(itemBodyEl)
    const rendered = expandShallow(itemBody.render())
    const dismissBtn = findNodes(rendered, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss').length > 0)[0]
    assert.ok(dismissBtn)
    dismissBtn.props.onPress()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].endpoint, 'dismiss-blocked')
    assert.deepEqual(calls[0].payload, { botId: 'b1', at: 0 })
    itemBody.unmount()

    // Bulk Dismiss all sends `at: 0` for row.at === 0 alongside positive `at`.
    const header = list.props.renderSectionHeader({ section: fixSection })
    const dismissAllBtn = findNodes(header, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    assert.ok(dismissAllBtn)
    dismissAllBtn.props.onPress()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(calls.length, 2)
    assert.equal(calls[1].endpoint, 'dismiss-blocked')
    assert.deepEqual(calls[1].payload, { items: [{ botId: 'b1', at: 0 }, { botId: 'b2', at: 600 }] })
  } finally {
    screen.unmount()
  }
})

test('StrictMode double-effect replay resets mountedRef in ItemBody, NeedsYou, and QuestionBody', async () => {
  // 1. QuestionBody
  const q = mountQuestion({
    question: { id: 'q1', question: 'Pick one?', options: [{ label: 'A' }] },
    sessionId: 's1',
    call: async () => { throw new Error('Network down') },
  })
  try {
    q.render()
    q.replayEffects()
    const dismissBtn = findNodes(q.render(), n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
    dismissBtn.props.onPress()
    await new Promise(resolve => setTimeout(resolve, 10))
    const afterTree = q.render()
    const alert = findNodes(afterTree, n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]
    assert.equal(alert?.props?.children, 'Network down', 'QuestionBody surfaces error after StrictMode effect replay')
    const dismissAfter = findNodes(afterTree, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
    assert.equal(dismissAfter.props.disabled, false, 'QuestionBody resets busy after StrictMode effect replay')
  } finally {
    q.unmount()
  }

  // 2. NeedsYou + ItemBody
  const team = {
    bots: [
      { id: 'b1', name: 'Alpha', blocked: { at: 100, summary: 'Err 1' } },
      { id: 'b2', name: 'Beta', blocked: { at: 200, summary: 'Err 2' } },
    ],
    rooms: [],
    inbox: {
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', botId: 'b1', at: 100, summary: 'Err 1' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', botId: 'b2', at: 200, summary: 'Err 2' },
      ],
    },
  }
  const screen = mountNeedsYou({
    team,
    call: async () => { throw new Error('Offline') },
  })
  try {
    screen.render()
    screen.replayEffects()
    const list = findNodes(screen.render(), n => n.type === 'SectionList')[0]
    const fixSection = list.props.sections.find((s: any) => s.group === 'fix')

    // NeedsYou Dismiss all
    const header = list.props.renderSectionHeader({ section: fixSection })
    const dismissAllBtn = findNodes(header, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    dismissAllBtn.props.onPress()
    await new Promise(resolve => setTimeout(resolve, 10))
    const listAfter = findNodes(screen.render(), n => n.type === 'SectionList')[0]
    const headerAfter = listAfter.props.renderSectionHeader({ section: listAfter.props.sections[0] })
    const batchAlert = findNodes(headerAfter, n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]
    assert.equal(batchAlert?.props?.children, 'Offline', 'NeedsYou surfaces dismissAllError after StrictMode effect replay')
    const dismissAllAfter = findNodes(headerAfter, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    assert.equal(dismissAllAfter.props.disabled, false, 'NeedsYou resets dismissingAll after StrictMode effect replay')

    // ItemBody single Dismiss
    const itemBodyEl = findNodes(listAfter.props.renderItem({ item: fixSection.data[0] }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const itemBody = mountFunctionNode(itemBodyEl)
    itemBody.render()
    itemBody.replayEffects()
    const bodyBefore = expandShallow(itemBody.render())
    const singleDismiss = findNodes(bodyBefore, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss').length > 0)[0]
    singleDismiss.props.onPress()
    await new Promise(resolve => setTimeout(resolve, 10))
    const bodyAfter = expandShallow(itemBody.render())
    const rowAlert = findNodes(bodyAfter, n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]
    assert.equal(rowAlert?.props?.children, 'Offline', 'ItemBody surfaces error after StrictMode effect replay')
    const singleDismissAfter = findNodes(bodyAfter, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss').length > 0)[0]
    assert.equal(singleDismissAfter.props.disabled, false, 'ItemBody resets busy after StrictMode effect replay')
    itemBody.unmount()
  } finally {
    screen.unmount()
  }
})

test('QuestionBody does not overwrite new question local input state when previous question dismiss/send resolves in-place', async () => {
  for (const action of ['dismiss', 'send'] as const) {
    let resolveInFlight!: () => void
    const drafts = new Map<string, unknown>([
      ['question:s1:q1/custom', 'old draft'],
      ['question:s1:q2/custom', 'new draft'],
    ])
    const q = mountQuestion({
      question: { id: 'q1', question: 'First?', options: [{ label: 'Opt 1' }], multiSelect: true },
      sessionId: 's1',
      drafts,
      call: () => new Promise<void>(resolve => { resolveInFlight = resolve }),
    })
    try {
      const tree1 = q.render()
      if (action === 'dismiss') {
        const dismissBtn = findNodes(tree1, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
        dismissBtn.props.onPress()
      } else {
        const submitBtn = findNodes(tree1, n => n.type === 'DeepViewButton' && n.props?.label === 'Submit')[0]
        submitBtn.props.onPress()
      }

      // Same component instance switches in-place to q2 while q1's request is still in flight.
      // Defer passive useEffect flush so q1 resolves between commit (useLayoutEffect) and passive effects.
      const q2 = { id: 'q2', question: 'Second?', options: [{ label: 'Opt 2' }], multiSelect: true }
      const tree2 = q.render({ question: q2 }, { flushEffects: false })
      const input2 = findNodes(tree2, n => n.type === 'TextInput')[0]
      input2.props.onChangeText('draft for q2')

      // Resolve q1's in-flight request before passive useEffect runs.
      resolveInFlight()
      await new Promise(resolve => setTimeout(resolve, 10))
      q.flushEffects()

      const treeAfter = q.render({ question: q2 })
      assert.equal(drafts.has('question:s1:q1/custom'), false, `${action}: clears old question draft from map`)
      assert.equal(drafts.has('question:s1:q2/custom'), true, `${action}: preserves new question draft in map`)
      const inputAfter = findNodes(treeAfter, n => n.type === 'TextInput')[0]
      assert.equal(inputAfter.props.value, 'draft for q2', `${action}: does not wipe new question local custom input`)
      const submitAfter = findNodes(treeAfter, n => n.type === 'DeepViewButton' && n.props?.label === 'Submit')[0]
      assert.equal(submitAfter.props.disabled, false, `${action}: does not settle/disable new question`)
    } finally {
      q.unmount()
    }
  }
})

test('NeedsYou skips success haptics when dismiss-blocked returns empty dismissed array while still refreshing', async () => {
  const haptics: string[] = []
  ;(globalThis as any).__qHaptics = haptics
  let refreshCount = 0
  let nextDismissed: string[] = []
  const team = {
    bots: [
      { id: 'b1', name: 'Alpha', blocked: { at: 100, summary: 'Err 1' } },
      { id: 'b2', name: 'Beta', blocked: { at: 100, summary: 'Err 2' } },
    ],
    rooms: [],
    inbox: {
      items: [
        { id: 'blocked:b1', kind: 'blocked', group: 'fix', botId: 'b1', at: 100, summary: 'Err 1' },
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', botId: 'b2', at: 100, summary: 'Err 2' },
      ],
    },
  }
  const screen = mountNeedsYou({
    team,
    refresh: () => { refreshCount++ },
    call: async () => ({ dismissed: nextDismissed }),
  })
  try {
    const list = findNodes(screen.render(), n => n.type === 'SectionList')[0]
    const fixSection = list.props.sections.find((s: any) => s.group === 'fix')
    const b1Row = fixSection.data.find((r: any) => r.botId === 'b1')
    const initialRefreshCount = refreshCount

    // 1. Single-card Dismiss with empty dismissed: no success haptic, still calls refresh().
    const itemBodyEl = findNodes(list.props.renderItem({ item: b1Row }), n => typeof n.type === 'function' && n.type.name === 'ItemBody')[0]
    const itemBody = mountFunctionNode(itemBodyEl)
    try {
      const rendered = expandShallow(itemBody.render())
      const dismissBtn = findNodes(rendered, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss').length > 0)[0]
      assert.ok(dismissBtn)
      dismissBtn.props.onPress()
      await new Promise(resolve => setTimeout(resolve, 10))
      assert.deepEqual(haptics, [], 'single dismiss with empty dismissed must not trigger success haptic')
      assert.equal(refreshCount, initialRefreshCount + 1, 'single dismiss with empty dismissed still calls refresh')

      // 2. Single-card Dismiss with non-empty dismissed: triggers success haptic and calls refresh().
      nextDismissed = ['b1']
      const rendered2 = expandShallow(itemBody.render())
      const dismissBtn2 = findNodes(rendered2, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss').length > 0)[0]
      dismissBtn2.props.onPress()
      await new Promise(resolve => setTimeout(resolve, 10))
      assert.deepEqual(haptics, ['success'], 'single dismiss with non-empty dismissed triggers success haptic')
      assert.equal(refreshCount, initialRefreshCount + 2, 'single dismiss with non-empty dismissed calls refresh')
    } finally {
      itemBody.unmount()
    }

    // 3. Bulk Dismiss all with empty dismissed: no success haptic, still calls refresh().
    haptics.length = 0
    nextDismissed = []
    const header = list.props.renderSectionHeader({ section: fixSection })
    const dismissAllBtn = findNodes(header, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    assert.ok(dismissAllBtn)
    dismissAllBtn.props.onPress()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(haptics, [], 'bulk dismiss with empty dismissed must not trigger success haptic')
    assert.equal(refreshCount, initialRefreshCount + 3, 'bulk dismiss with empty dismissed still calls refresh')

    // 4. Bulk Dismiss all with non-empty dismissed: triggers success haptic and calls refresh().
    nextDismissed = ['b1']
    const listAfter = findNodes(screen.render(), n => n.type === 'SectionList')[0]
    const headerAfter = listAfter.props.renderSectionHeader({ section: listAfter.props.sections.find((s: any) => s.group === 'fix') })
    const dismissAllBtn2 = findNodes(headerAfter, n => n.type === 'Pressable' && findNodes(n, t => t.type === 'Text' && t.props?.children === 'Dismiss all').length > 0)[0]
    dismissAllBtn2.props.onPress()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(haptics, ['success'], 'bulk dismiss with non-empty dismissed triggers success haptic')
    assert.equal(refreshCount, initialRefreshCount + 4, 'bulk dismiss with non-empty dismissed calls refresh')
  } finally {
    delete (globalThis as any).__qHaptics
    screen.unmount()
  }
})

test('HandoffBody preserves in-flight browser-give-back guard across unmount and remount', async () => {
  const calls: { endpoint: string; payload: any }[] = []
  let resolveInFlight!: () => void
  const call = (endpoint: string, payload?: any) => {
    calls.push({ endpoint, payload })
    return new Promise<void>(resolve => { resolveInFlight = resolve })
  }
  const handoffProps = {
    handoff: { callId: 'c-remount', reason: 'Verify login' },
    botId: 'b1',
    call,
    p: palette,
  }

  const first = mountFunctionNode({ type: HandoffBodyFn, props: handoffProps })
  const firstTree = first.render()
  const doneFirst = findNodes(firstTree, n => n.type === 'DeepViewButton' && n.props?.label === 'Done')[0]
  assert.equal(doneFirst.props.disabled, false)
  doneFirst.props.onPress()
  assert.equal(calls.length, 1)

  // Simulate SectionList/FlatList scrolling the card out of view (unmount) and back in (remount).
  first.unmount()
  const remounted = mountFunctionNode({ type: HandoffBodyFn, props: handoffProps })
  try {
    const remountTree = remounted.render()
    const doneRemount = findNodes(remountTree, n => n.type === 'DeepViewButton' && n.props?.label === 'Done')[0]
    const skipRemount = findNodes(remountTree, n => n.type === 'DeepViewButton' && n.props?.label === 'Skip')[0]
    assert.equal(doneRemount.props.disabled, true, 'Done must stay disabled after remount while in flight')
    assert.equal(skipRemount.props.disabled, true, 'Skip must stay disabled after remount while in flight')
    doneRemount.props.onPress()
    skipRemount.props.onPress()
    assert.equal(calls.length, 1, 'remounted HandoffBody must not send duplicate browser-give-back')

    // Settling the original request re-enables the remounted instance.
    resolveInFlight()
    await new Promise(resolve => setTimeout(resolve, 10))
    const settledTree = remounted.render()
    const doneAfter = findNodes(settledTree, n => n.type === 'DeepViewButton' && n.props?.label === 'Done')[0]
    assert.equal(doneAfter.props.disabled, false, 'Done re-enables on remounted instance once in-flight call settles')
  } finally {
    remounted.unmount()
  }
})

test('BlockedBody and FailureBody disable Pick another model in readOnly mode and Chat/ModelSheet guard team.readOnly', () => {
  const call = async () => true
  const blockedTail = mountFunctionNode({
    type: PendingTailCardFn,
    props: {
      spec: {
        kind: 'blocked',
        bot: { id: 'b1', name: 'Alpha', blocked: { code: 'CONTEXT_OVERFLOW', provider: 'openai', at: 100 } },
      },
      p: palette,
      readOnly: true,
      onOpenBotDetails: () => {},
      call,
    },
  })
  const blockedBodyEl = findNodes(blockedTail.render(), n => typeof n.type === 'function')[0]
  const blockedBody = mountFunctionNode(blockedBodyEl)
  const pickBlocked = findNodes(blockedBody.render(), n => n.type === 'DeepViewButton' && n.props?.label === 'Pick another model')[0]
  assert.ok(pickBlocked, 'BlockedBody renders Pick another model')
  assert.equal(pickBlocked.props.disabled, true, 'BlockedBody disables Pick another model when readOnly')
  blockedBody.unmount()
  blockedTail.unmount()

  const failureTail = mountFunctionNode({
    type: PendingTailCardFn,
    props: {
      spec: {
        kind: 'failure',
        botId: 'b1',
        botName: 'Alpha',
        sessionId: 's1',
        failure: { code: 'UNKNOWN_MODEL', message: 'Model failed' },
      },
      p: palette,
      readOnly: true,
      onOpenBotDetails: () => {},
      call,
    },
  })
  const failureBodyEl = findNodes(failureTail.render(), n => typeof n.type === 'function')[0]
  const failureBody = mountFunctionNode(failureBodyEl)
  const pickFailure = findNodes(failureBody.render(), n => n.type === 'DeepViewButton' && n.props?.label === 'Pick another model')[0]
  assert.ok(pickFailure, 'FailureBody renders Pick another model')
  assert.equal(pickFailure.props.disabled, true, 'FailureBody disables Pick another model when readOnly')
  failureBody.unmount()
  failureTail.unmount()

  const chatSrc = read('../Chat.tsx')
  assert.match(chatSrc, /useEffect\(\(\) => \{\s*if \(team\?\.readOnly\) setModelPickerOpen\(false\)\s*\}, \[team\?\.readOnly\]\)/)
  assert.match(chatSrc, /onOpenBotDetails=\{\(\) => \{\s*if \(bot !== undefined && !team\?\.readOnly\) setModelPickerOpen\(true\)\s*\}\}/)
  assert.match(chatSrc, /<ModelSheet visible=\{modelPickerOpen && bot !== undefined && !team\?\.readOnly\}/)

  const modelMenuSrc = read('../model-menu.tsx')
  assert.match(modelMenuSrc, /const readOnly = bot !== undefined && Boolean\(team\?\.readOnly\)/)
  assert.match(modelMenuSrc, /if \(bot === undefined \|\| readOnly \|\| savingLockRef\.current\)/)
  assert.match(modelMenuSrc, /if \(bot === undefined \|\| readOnly \|\| pending === null \|\| savingLockRef\.current\) return/)
  assert.match(modelMenuSrc, /const readOnly = content\.bot !== undefined && Boolean\(team\?\.readOnly\)/)
  assert.match(modelMenuSrc, /if \(visible && readOnly\) onClose\(\)/)
  assert.match(modelMenuSrc, /<BottomSheet visible=\{visible && !readOnly\} locked=\{busy\} onClose=\{onClose\}>/)
  assert.equal(
    (modelMenuSrc.match(/accessibilityState=\{\{ checked, disabled: savingKey !== null \|\| readOnly \}\}\s*disabled=\{savingKey !== null \|\| readOnly\}/g) ?? []).length,
    2,
    'ModelSheetContent modelRow and cliModelRow both disable on savingKey !== null || readOnly',
  )
  assert.match(modelMenuSrc, /<EffortBar[\s\S]*?disabled=\{savingKey !== null \|\| readOnly\}/)
})

test('QuestionBody.send guards in-flight double-tap and mountedRef prevents post-unmount setState', async () => {
  // 1. QuestionBody.send in-flight double-tap guard (Submit twice + Dismiss while send is pending).
  const calls: { endpoint: string; payload: unknown }[] = []
  let releaseSend!: () => void
  const mounted = mountQuestion({
    question: { id: 'q-send', question: 'Pick one', multiSelect: true, options: [{ label: 'A' }] },
    sessionId: 's-send',
    call: async (endpoint, payload) => {
      calls.push({ endpoint, payload })
      await new Promise<void>(resolve => { releaseSend = resolve })
    },
  })
  try {
    const tree = mounted.render()
    const submitBtn = findNodes(tree, n => n.type === 'DeepViewButton' && n.props?.label === 'Submit')[0]
    const dismissBtn = findNodes(tree, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
    assert.ok(submitBtn && dismissBtn)

    submitBtn.props.onPress()
    submitBtn.props.onPress()
    dismissBtn.props.onPress()
    assert.equal(calls.length, 1, 'QuestionBody.send must block second in-flight click and concurrent dismiss')
    assert.equal(calls[0].endpoint, 'answer-question')

    releaseSend()
    await new Promise(resolve => setTimeout(resolve, 10))
  } finally {
    mounted.unmount()
  }

  // 2. Unmounting mid-request skips all setState calls via mountedRef for both resolve and reject.
  for (const action of ['send', 'dismiss'] as const) {
    for (const outcome of ['resolve', 'reject'] as const) {
      let settle!: () => void
      const q = mountQuestion({
        question: { id: `q-${action}-${outcome}`, question: 'Unmount?', multiSelect: true, options: [{ label: 'A' }] },
        sessionId: 's-unmount',
        call: () => new Promise<void>((resolve, reject) => {
          settle = () => {
            if (outcome === 'resolve') resolve()
            else reject(new Error('Host offline'))
          }
        }),
      })
      const tree = q.render()
      const btn = findNodes(
        tree,
        n => n.type === 'DeepViewButton' && n.props?.label === (action === 'send' ? 'Submit' : 'Dismiss'),
      )[0]
      assert.ok(btn)
      btn.props.onPress()
      q.unmount()
      settle()
      await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(
        q.getPostUnmountSetStateCalls(),
        0,
        `QuestionBody.${action} (${outcome}) must not call setState after unmount`,
      )
    }
  }
})
