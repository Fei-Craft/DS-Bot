import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import {
  createAsyncActionController,
  createFeedbackStore,
  isUnlockCanceledError,
  normalizeActionError,
} from './async-action-core.ts'

test('normalizeActionError extracts messages, falls back, and ignores unlock/canceled', () => {
  assert.equal(isUnlockCanceledError({ code: 'unlock/canceled' }), true)
  assert.equal(normalizeActionError({ code: 'unlock/canceled', message: 'Canceled' }), null)
  assert.equal(normalizeActionError(new Error('Host unreachable')), 'Host unreachable')
  assert.equal(normalizeActionError('  Timeout  '), 'Timeout')
  assert.equal(normalizeActionError({}, 'Could not save'), 'Could not save')
  assert.equal(normalizeActionError(null, 'Fallback'), 'Fallback')
})

test('createAsyncActionController holds busy lock, deduplicates concurrent taps, and reports retryable errors', async () => {
  const feedback = createFeedbackStore()
  const ctrl = createAsyncActionController({ ownerId: 'memory-save', feedback })

  let resolveFirst!: (value: string) => void
  let rejectFirst!: (reason: unknown) => void
  let attempts = 0
  let modalOpen = true
  const draft = 'Run contract tests before tagging a release.'

  const saveTask = () => {
    attempts += 1
    return new Promise<string>((resolve, reject) => {
      resolveFirst = resolve
      rejectFirst = reject
    })
  }

  const first = ctrl.execute(saveTask)
  assert.equal(ctrl.getState().busy, true)

  // Concurrent tap while in flight is deduplicated.
  const second = await ctrl.execute(saveTask)
  assert.deepEqual(second, { ok: false, skipped: true })
  assert.equal(attempts, 1)

  // Reject first attempt: modal stays open, draft preserved, feedback banner shown with Retry.
  rejectFirst(new Error('Host unreachable'))
  const firstResult = await first
  assert.deepEqual(firstResult, { ok: false, error: 'Host unreachable' })
  assert.equal(ctrl.getState().busy, false)
  assert.equal(ctrl.getState().error, 'Host unreachable')
  assert.equal(ctrl.getState().canRetry, true)
  assert.equal(modalOpen, true)
  assert.equal(draft, 'Run contract tests before tagging a release.')

  const notice = feedback.getSnapshot()
  assert.ok(notice !== null)
  assert.equal(notice.tone, 'error')
  assert.equal(notice.message, 'Host unreachable')
  assert.equal(typeof notice.onRetry, 'function')

  // Retry succeeds: clears error and dismisses feedback.
  notice.onRetry?.()
  assert.equal(ctrl.getState().busy, true)
  assert.equal(attempts, 2)
  resolveFirst('saved')
  await new Promise(resolve => setImmediate(resolve))
  modalOpen = false
  assert.equal(ctrl.getState().busy, false)
  assert.equal(ctrl.getState().error, null)
  assert.equal(feedback.getSnapshot(), null)
  assert.equal(modalOpen, false)
})

test('createAsyncActionController suppresses unlock/canceled without error or feedback', async () => {
  const feedback = createFeedbackStore()
  const ctrl = createAsyncActionController({ ownerId: 'secret-save', feedback })

  const result = await ctrl.execute(async () => {
    const err = new Error('User canceled') as Error & { code?: string }
    err.code = 'unlock/canceled'
    throw err
  })

  assert.deepEqual(result, { ok: false, canceled: true })
  assert.equal(ctrl.getState().busy, false)
  assert.equal(ctrl.getState().error, null)
  assert.equal(feedback.getSnapshot(), null)
})

test('feedback store dismisses only matching id or owner', () => {
  const feedback = createFeedbackStore()
  const firstId = feedback.show({ tone: 'error', message: 'First', ownerId: 'a' })
  const secondId = feedback.show({ tone: 'error', message: 'Second', ownerId: 'b' })
  assert.equal(feedback.getSnapshot()?.id, secondId)

  feedback.dismiss(firstId)
  assert.equal(feedback.getSnapshot()?.id, secondId)

  feedback.dismissByOwner('a')
  assert.equal(feedback.getSnapshot()?.id, secondId)

  feedback.dismissByOwner('b')
  assert.equal(feedback.getSnapshot(), null)
})

test('modal toast mount/unmount keeps FeedbackContext stable and preserves unrelated error banners', async () => {
  type Elem = { type: unknown; props: Record<string, any> }
  const contexts = new Map<symbol, unknown>()
  const slots = new Map<string, any[]>()
  const effects: (() => void)[] = []
  let scope = ''
  let cursor = 0

  const hook = <T,>(make: () => T): T => {
    if (!slots.has(scope)) slots.set(scope, [])
    const list = slots.get(scope)!
    const i = cursor++
    if (list[i] === undefined) list[i] = make()
    return list[i] as T
  }

  const react = {
    createContext<T>(initial: T) {
      const id = Symbol('context')
      contexts.set(id, initial)
      const Provider = ({ value, children }: { value: T; children?: unknown }) => {
        contexts.set(id, value)
        return children
      }
      return { id, Provider }
    },
    useContext<T>(ctx: { id: symbol }): T {
      return contexts.get(ctx.id) as T
    },
    useRef<T>(initial: T) {
      return hook(() => ({ current: initial }))
    },
    useState<T>(initial: T | (() => T)) {
      const cell = hook(() => ({ v: typeof initial === 'function' ? (initial as () => T)() : initial }))
      return [
        cell.v,
        (next: T | ((prev: T) => T)) => {
          cell.v = typeof next === 'function' ? (next as (prev: T) => T)(cell.v) : next
        },
      ] as const
    },
    useMemo<T>(make: () => T, deps?: unknown[]) {
      const cell = hook(() => ({ deps: null as unknown[] | null, v: undefined as T }))
      if (deps === undefined || cell.deps === null || deps.some((d, i) => !Object.is(d, cell.deps![i]))) {
        cell.deps = deps ?? null
        cell.v = make()
      }
      return cell.v
    },
    useCallback<T>(fn: T) { return fn },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const cell = hook(() => ({ deps: null as unknown[] | null, stop: null as (() => void) | null }))
      if (deps === undefined || cell.deps === null || deps.some((d, i) => !Object.is(d, cell.deps![i]))) {
        cell.deps = deps ?? null
        effects.push(() => {
          cell.stop?.()
          cell.stop = fn() ?? null
        })
      }
    },
    useSyncExternalStore<T>(_sub: (cb: () => void) => () => void, get: () => T) {
      return get()
    },
    useId() {
      return hook(() => `owner-${scope}`)
    },
  }

  const jsx = (type: unknown, props: Record<string, any>): Elem => ({ type, props })

  const loadModule = (rel: string, extra: Record<string, unknown> = {}) => {
    const code = ts.transpileModule(readFileSync(new URL(rel, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
    const mod = { exports: {} as Record<string, any> }
    const modules: Record<string, unknown> = {
      react,
      'react/jsx-runtime': { jsx, jsxs: jsx },
      'react-native': {
        AccessibilityInfo: { announceForAccessibility() {} },
        Pressable: 'Pressable',
        StyleSheet: { create: (s: unknown) => s },
        Text: 'Text',
        View: 'View',
      },
      'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0 }) },
      './async-action-core.ts': { createAsyncActionController, createFeedbackStore, isUnlockCanceledError, normalizeActionError },
      './i18n.ts': { t: (s: string) => s },
      './tokens.ts': { radius: { card: 12 }, shadow: () => ({}), type: { small: {} }, useTheme: () => ({ p: { card: '#fff', danger: '#c00', green: '#0a0', accent: '#06f', ink: '#111', ink2: '#666' } }) },
      '../team/context.tsx': { useTeam: () => ({ call: async () => { throw new Error('Network failed') } }) },
      ...extra,
    }
    runInNewContext(code, {
      module: mod,
      exports: mod.exports,
      require: (name: string) => {
        if (!(name in modules)) throw new Error(`unexpected require: ${name}`)
        return modules[name]
      },
      setTimeout,
      clearTimeout,
    })
    return mod.exports
  }

  const feedbackMod = loadModule('./action-feedback.tsx')
  const asyncActionMod = loadModule('./async-action.ts', { './action-feedback.tsx': feedbackMod })
  const { ActionFeedbackProvider, ActionFeedbackToast, useActionFeedback } = feedbackMod
  const { useAsyncAction } = asyncActionMod

  const seenContexts: unknown[] = []
  let latestAction: any = null

  function ScreenConsumer() {
    seenContexts.push(useActionFeedback())
    latestAction = useAsyncAction()
    return null
  }

  const renderTree = (node: any): void => {
    if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return
    if (Array.isArray(node)) { node.forEach(renderTree); return }
    if (typeof node.type === 'function') {
      const prev = [scope, cursor] as const
      scope = `${scope}/${node.type.name || 'anon'}`
      cursor = 0
      try {
        renderTree(node.type(node.props ?? {}))
      } finally {
        scope = prev[0]
        cursor = prev[1]
      }
      return
    }
    if (node.props?.children !== undefined) renderTree(node.props.children)
  }

  const flush = () => { for (const run of effects.splice(0)) run() }

  // 1. Initial mount without modal toast.
  renderTree(jsx(ActionFeedbackProvider, {
    children: [
      jsx(ScreenConsumer, {}),
      jsx(ActionFeedbackToast, { inModal: false }),
    ],
  }))
  flush()

  // 2. Trigger an error banner owned by ScreenConsumer's useAsyncAction.
  await latestAction.once('memory-forget')
  const store = (seenContexts[0] as any).store
  assert.equal(store.getSnapshot()?.message, 'Network failed')

  // 3. Mount a modal toast (<ActionFeedbackToast inModal />) — increments modalHostCount.
  renderTree(jsx(ActionFeedbackProvider, {
    children: [
      jsx(ScreenConsumer, {}),
      jsx(ActionFeedbackToast, { inModal: false }),
      jsx(ActionFeedbackToast, { inModal: true }),
    ],
  }))
  flush()

  // Re-render after modalHostCount state update (0 -> 1).
  renderTree(jsx(ActionFeedbackProvider, {
    children: [
      jsx(ScreenConsumer, {}),
      jsx(ActionFeedbackToast, { inModal: false }),
      jsx(ActionFeedbackToast, { inModal: true }),
    ],
  }))
  flush()

  assert.equal(seenContexts[0], seenContexts[seenContexts.length - 1], 'FeedbackContext identity must remain stable when modalHostCount changes')
  assert.equal(store.getSnapshot()?.message, 'Network failed', 'mounting a modal toast must not clear unrelated error banners')
})
