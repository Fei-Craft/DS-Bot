import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import {
  createAsyncActionController,
  createFeedbackStore,
  isUnlockCanceledError,
  normalizeActionError,
} from './async-action-core.ts'

const require = createRequire(import.meta.url)
const React = require('react')
const ReactJsxRuntime = require('react/jsx-runtime')
const { createRoot } = require('react-dom/client')
const { installMiniDom } = await import('../../../app/test/mini-dom.mjs')

test('normalizeActionError extracts messages, falls back, and ignores unlock/canceled', () => {
  assert.equal(isUnlockCanceledError({ code: 'unlock/canceled' }), true)
  assert.equal(normalizeActionError({ code: 'unlock/canceled', message: 'Canceled' }), null)
  assert.equal(normalizeActionError(new Error('Host unreachable')), 'Host unreachable')
  assert.equal(normalizeActionError(new Error(), 'Localized fallback'), 'Localized fallback')
  assert.equal(normalizeActionError(new Error('   '), 'Localized fallback'), 'Localized fallback')
  assert.equal(normalizeActionError({ message: '   ' }, 'Localized fallback'), 'Localized fallback')
  assert.equal(normalizeActionError('  Timeout  '), 'Timeout')
  assert.equal(normalizeActionError({}, 'Could not save'), 'Could not save')
  assert.equal(normalizeActionError(null, 'Fallback'), 'Fallback')
})

test('createAsyncActionController holds busy lock, deduplicates concurrent taps, and invalidates stale onRetry after clearError', async () => {
  const feedback = createFeedbackStore()
  const ctrl = createAsyncActionController({ ownerId: 'memory-save', feedback })

  let resolveFirst!: (value: string) => void
  let rejectFirst!: (reason: unknown) => void
  let attempts = 0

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

  // Reject first attempt: feedback banner shown with Retry.
  rejectFirst(new Error('Host unreachable'))
  const firstResult = await first
  assert.deepEqual(firstResult, { ok: false, error: 'Host unreachable' })
  assert.equal(ctrl.getState().busy, false)
  assert.equal(ctrl.getState().error, 'Host unreachable')
  assert.equal(ctrl.getState().canRetry, true)

  const staleNotice = feedback.getSnapshot()
  assert.ok(staleNotice !== null)
  assert.equal(staleNotice.tone, 'error')
  assert.equal(staleNotice.message, 'Host unreachable')
  assert.equal(typeof staleNotice.onRetry, 'function')

  // clearError dismisses banner and invalidates even a previously captured onRetry callback.
  ctrl.clearError()
  assert.equal(ctrl.getState().error, null)
  assert.equal(ctrl.getState().canRetry, false)
  assert.equal(feedback.getSnapshot(), null)
  staleNotice.onRetry?.()
  assert.equal(attempts, 1, 'invoking a stale onRetry callback after clearError must be a no-op')

  // retryable: false omits onRetry and leaves canRetry false.
  const nonRetry = await ctrl.execute(async () => { throw new Error('One-shot error') }, { retryable: false })
  assert.deepEqual(nonRetry, { ok: false, error: 'One-shot error' })
  assert.equal(ctrl.getState().canRetry, false)
  assert.equal(feedback.getSnapshot()?.onRetry, undefined)

  // Retry succeeds when not cleared.
  const third = ctrl.execute(saveTask)
  rejectFirst(new Error('Temporary outage'))
  await third
  feedback.getSnapshot()?.onRetry?.()
  assert.equal(ctrl.getState().busy, true)
  assert.equal(attempts, 3)
  resolveFirst('saved')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ctrl.getState().busy, false)
  assert.equal(ctrl.getState().error, null)
  assert.equal(feedback.getSnapshot(), null)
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

const transpiledCache = new Map<string, string>()
const transpileCached = (rel: string) => {
  let out = transpiledCache.get(rel)
  if (out === undefined) {
    out = ts.transpileModule(
      readFileSync(new URL(rel, import.meta.url), 'utf8'),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
    ).outputText
    transpiledCache.set(rel, out)
  }
  return out
}

function loadMobileUiHarness(
  callImpl: (name: string, body?: Record<string, unknown>) => Promise<unknown>,
  teamOverride?: Record<string, unknown>,
  options?: { translate?: (s: string, params?: Record<string, unknown>) => string; platform?: 'ios' | 'android' | 'web' },
) {
  // Real React DOM primitives mimicking React Native host components.
  // Crucially, Modal keeps children mounted even when visible={false} to catch any
  // assumption that RN Modal unmounts its subtree on close.
  const announcements: string[] = []
  const alerts: { title: string; message?: string }[] = []
  const rnMock = {
    AccessibilityInfo: { announceForAccessibility(msg: string) { announcements.push(msg) } },
    ActivityIndicator: () => React.createElement('span', { 'data-rn': 'ActivityIndicator' }),
    Alert: { alert(title: string, message?: string) { alerts.push({ title, message }) } },
    Image: (props: any) => React.createElement('img', { src: props.source?.uri }),
    KeyboardAvoidingView: (props: any) => React.createElement('div', { 'data-rn': 'KeyboardAvoidingView' }, props.children),
    Modal: (props: any) => React.createElement('div', {
      'data-rn': 'Modal',
      'data-visible': props.visible ? 'true' : 'false',
    }, props.children),
    Platform: { OS: options?.platform ?? 'ios' },
    Pressable: (props: any) => React.createElement('button', {
      type: 'button',
      disabled: Boolean(props.disabled),
      'aria-label': props.accessibilityLabel,
      onClick: () => { if (!props.disabled) props.onPress?.() },
    }, props.children),
    ScrollView: (props: any) => React.createElement('div', { 'data-rn': 'ScrollView' }, props.children),
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
    Switch: (props: any) => React.createElement('input', { type: 'checkbox', checked: Boolean(props.value), onChange: () => props.onValueChange?.(!props.value) }),
    Text: (props: any) => React.createElement('span', {
      'data-rn': 'Text',
      'data-number-of-lines': props.numberOfLines !== undefined ? String(props.numberOfLines) : undefined,
    }, props.children),
    TextInput: (props: any) => React.createElement('input', {
      type: 'text',
      placeholder: props.placeholder,
      value: props.value ?? '',
      disabled: props.editable === false,
      onInput: (e: any) => props.onChangeText?.(e.target.value),
      onChange: (e: any) => props.onChangeText?.(e.target.value),
    }),
    View: (props: any) => React.createElement('div', {
      'data-rn': 'View',
      'data-accessible': props.accessible ? 'true' : undefined,
      role: props.accessibilityRole === 'alert' ? 'alert' : undefined,
    }, props.children),
  }

  const formMock = {
    PAGE_INSET: 16,
    Page: (props: any) => React.createElement('div', { 'data-ui': 'Page' }, props.children),
    PageScroll: (props: any) => React.createElement('div', { 'data-ui': 'PageScroll' }, props.children),
    Section: (props: any) => React.createElement('div', { 'data-ui': 'Section' },
      props.label ? React.createElement(rnMock.Text, null, props.label) : null,
      props.children,
    ),
    Row: (props: any) => {
      const content = [
        React.createElement(rnMock.Text, { key: 'l' }, props.label),
        props.hint ? React.createElement(rnMock.Text, { key: 'h' }, props.hint) : null,
        props.value !== undefined ? React.createElement(rnMock.Text, { key: 'v' }, props.value) : null,
        props.end ?? null,
      ]
      return props.onPress
        ? React.createElement(rnMock.Pressable, { disabled: props.disabled, accessibilityLabel: props.accessibilityLabel, onPress: props.onPress }, content)
        : React.createElement('div', { 'data-ui': 'Row' }, content)
    },
    InputRow: (props: any) => React.createElement('div', { 'data-ui': 'InputRow' },
      React.createElement(rnMock.TextInput, {
        ...props,
        placeholder: props.placeholder ?? props.label,
        editable: !props.disabled && props.editable !== false,
      }),
      props.end ?? null,
    ),
    Button: (props: any) => React.createElement(rnMock.Pressable, {
      disabled: Boolean(props.disabled || props.busy),
      onPress: props.onPress,
    }, props.label),
    ButtonRow: (props: any) => React.createElement('div', { 'data-ui': 'ButtonRow' }, props.children),
    ErrorNote: (props: any) => (props.text ? React.createElement('span', { 'data-rn': 'Text', 'data-ui': 'ErrorNote' }, props.text) : null),
    Segmented: (props: any) => React.createElement('div', { 'data-ui': 'Segmented' },
      (props.options ?? []).map((opt: any) => React.createElement(rnMock.Pressable, {
        key: opt.id,
        disabled: props.disabled,
        onPress: () => props.onPick?.(opt.id),
      }, opt.label)),
    ),
    SwitchRow: (props: any) => React.createElement(rnMock.Pressable, {
      disabled: props.disabled,
      accessibilityLabel: props.label,
      onPress: () => props.onChange?.(!props.on),
    }, props.label),
    ChoiceRow: (props: any) => React.createElement('div', { 'data-ui': 'ChoiceRow' }, props.label),
    RadioRow: (props: any) => React.createElement(rnMock.Pressable, { disabled: props.disabled, onPress: props.onPress }, props.label),
    Field: (props: any) => React.createElement(rnMock.TextInput, { placeholder: props.placeholder ?? props.label, value: props.value ?? '', editable: !props.disabled }),
  }

  const loadMod = (rel: string, extra: Record<string, unknown>) => {
    const mod = { exports: {} as Record<string, any> }
    const base: Record<string, unknown> = {
      react: React,
      'react/jsx-runtime': ReactJsxRuntime,
      'react-native': rnMock,
      'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0 }) },
      '@react-navigation/native': { useIsFocused: () => true },
      './async-action-core.ts': { createAsyncActionController, createFeedbackStore, isUnlockCanceledError, normalizeActionError },
      './i18n.ts': { t: options?.translate ?? ((s: string, params?: Record<string, unknown>) => params ? s.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? '')) : s), timeLabel: () => '' },
      '../ui/i18n.ts': { t: options?.translate ?? ((s: string, params?: Record<string, unknown>) => params ? s.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? '')) : s), timeLabel: () => '' },
      './tokens.ts': { MONO: 'monospace', typedRow: {}, radius: { card: 12, row: 8, dialog: 12, item: 6 }, shadow: () => ({}), type: { small: {}, caption: {}, settingsRow: {}, rowPreview: {}, pageTitle: {} }, useTheme: () => ({ p: { card: '#fff', danger: '#c00', green: '#0a0', accent: '#06f', accentInk: '#fff', ink: '#111', ink2: '#666', ink3: '#999', line: '#eee', hover: '#f5f5f5' }, dark: false }) },
      '../ui/tokens.ts': { MONO: 'monospace', typedRow: {}, radius: { card: 12, row: 8, dialog: 12, item: 6 }, shadow: () => ({}), type: { small: {}, caption: {}, settingsRow: {}, rowPreview: {}, pageTitle: {} }, inkColor: () => '#111', useTheme: () => ({ p: { card: '#fff', danger: '#c00', green: '#0a0', accent: '#06f', accentInk: '#fff', ink: '#111', ink2: '#666', ink3: '#999', line: '#eee', hover: '#f5f5f5', bg: '#fff' }, dark: false }) },
      '../team/context.tsx': { useTeam: () => ({ team: teamOverride ?? { bots: [], rooms: [] }, call: callImpl }) },
      '../nav/sheet.tsx': { confirmDanger: (_t: string, _b: string, fn: () => void) => fn(), Sheet: (p: any) => React.createElement('div', null, p.children), SheetHeader: () => null, useInSheet: () => false },
      '../team/memory.ts': { memorySummaryText: () => null },
      '../ui/form.tsx': formMock,
      '../ui/top-bar.tsx': { TopBar: (props: any) => React.createElement('div', { 'data-ui': 'TopBar' }, props.title) },
      '../ui/bottom-sheet.tsx': { BottomSheet: (props: any) => React.createElement(rnMock.Modal, { visible: props.visible }, props.children) },
      '../ui/press.tsx': {
        Press: (props: any) => React.createElement(rnMock.Pressable, props),
        IconButton: (props: any) => React.createElement(rnMock.Pressable, { accessibilityLabel: props.label, disabled: props.disabled, onPress: props.onPress }, props.children),
      },
      '../ui/icons.tsx': { CheckIcon: () => null, ChevronLeftIcon: () => null, ChevronRightIcon: () => null, CloseIcon: () => null, FolderIcon: () => null, GearIcon: () => null, PauseIcon: () => null, PlayIcon: () => null, TrashIcon: () => null },
      '../ui/phrases.ts': { roomTitle: () => '' },
      '../ui/marks.tsx': { Avatar: () => null, RoomAvatar: () => null, COLOR_PAINT: {} },
      './model-menu.tsx': { ModelMenu: () => null, ModelPicker: () => null },
      '../nav/open-chat.ts': { openChat: () => {} },
      '../../../ds-bot/src/shared/characters.js': { lookOf: () => ({ shape: 'star', color: 'blue' }), PICKER_SHAPES: [], SHAPES: {} },
      ...extra,
    }
    runInNewContext(transpileCached(rel), {
      module: mod,
      exports: mod.exports,
      require: (name: string) => (name in base ? base[name] : {}),
      setTimeout,
      clearTimeout,
      setInterval: (...args: any[]) => (globalThis.setInterval as any)(...args),
      clearInterval: (...args: any[]) => (globalThis.clearInterval as any)(...args),
    })
    return mod.exports
  }

  const feedbackMod = loadMod('./action-feedback.tsx', {})
  const asyncActionMod = loadMod('./async-action.ts', { './action-feedback.tsx': feedbackMod })
  const sheetMod = loadMod('../nav/sheet.tsx', {
    'react-native-safe-area-context': {
      SafeAreaProvider: (p: any) => React.createElement('div', { 'data-ui': 'Sheet' }, p.children),
      useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
    },
    '../ui/action-feedback.tsx': feedbackMod,
    './in-sheet.ts': { InSheet: React.createContext(false), useInSheet: () => true },
    './confirm-danger': { confirmDanger: (_t: string, _b: string, fn: () => void) => fn() },
  })
  const manageMod = loadMod('../screens/manage.tsx', {
    '../ui/action-feedback.tsx': feedbackMod,
    '../ui/async-action.ts': asyncActionMod,
  })
  const settingsPagesMod = loadMod('../screens/settings-pages.tsx', {
    'expo-clipboard': { setStringAsync: async () => {} },
    '../team/app-update-store.ts': { useAppUpdate: () => ({ hasUpdate: false }) },
    '../team/app-version.ts': { currentAppVersion: () => '1.0.0' },
    '../ui/action-feedback.tsx': feedbackMod,
    '../ui/async-action.ts': asyncActionMod,
  })
  return { ...feedbackMod, ...asyncActionMod, ...manageMod, ...settingsPagesMod, RealSheet: sheetMod.Sheet, announcements, alerts } as Record<string, any>
}

const clickBtn = (el: any) => {
  el.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }))
}

const setInputValue = (el: any, value: string) => {
  el.value = value
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
  el.dispatchEvent(new window.Event('change', { bubbles: true }))
}

test('Memory component preserves draft on save failure, clears stale error on edit, saves latest draft, and never locks modalHostCount', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  const calls: { name: string; body?: Record<string, unknown> }[] = []
  let failAdd = true
  const longError = 'Disk full on remote host: unable to flush memory journal after 3 retries — please free space and try again.'

  const { ActionFeedbackProvider, ActionFeedbackToast, Memory } = loadMobileUiHarness(async (name, body) => {
    calls.push({ name, body })
    if (name === 'memory-view') return { entries: [] }
    if (name === 'memory-add' && failAdd) throw new Error(longError)
    if (name === 'memory-ask') throw new Error('Ask failed outside modal')
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Memory, { route: { params: { id: 'bot-1', name: 'Chief' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })

    // 1. Open Add modal
    const addBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Add')
    assert.ok(addBtn, 'Add button should render')
    await React.act(async () => { clickBtn(addBtn) })

    const modal = container.querySelector('[data-rn="Modal"]')
    assert.equal(modal?.getAttribute('data-visible'), 'true')

    // 2. Type initial draft and tap Save -> fails
    const textInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Text')
    assert.ok(textInput, 'Memory Text input should render')
    await React.act(async () => { setInputValue(textInput, 'Initial draft v1') })

    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')
    assert.ok(saveBtn, 'Save button should render')
    await React.act(async () => {
      clickBtn(saveBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    // Modal stays open, draft is preserved, and full error message renders inline via ErrorNote without a duplicate floating toast over Save.
    assert.equal(modal?.getAttribute('data-visible'), 'true', 'Modal must remain open on save failure')
    assert.equal(textInput.value, 'Initial draft v1', 'Draft must be preserved on save failure')
    const errorNote = modal?.querySelector('[data-ui="ErrorNote"]')
    assert.ok(errorNote, 'Modal should render inline ErrorNote for save failure')
    assert.ok(errorNote.textContent.includes(longError), 'Full long error text should be rendered')
    assert.equal(errorNote.getAttribute('data-number-of-lines'), null, 'Inline error must not truncate with numberOfLines')
    assert.equal(container.querySelector('[role="alert"]'), null, 'No duplicate floating ActionFeedbackToast should render for inline sheet save errors')

    // 3. Edit the draft after failure -> stale error note must clear immediately.
    await React.act(async () => { setInputValue(textInput, 'Updated draft v2') })
    assert.equal(container.querySelector('[data-ui="ErrorNote"]'), null, 'Editing draft must clear inline error note')

    // 4. Save updated draft -> succeeds with v2, closes modal, and releases modalHostCount.
    failAdd = false
    const saveBtn2 = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')
    await React.act(async () => {
      clickBtn(saveBtn2)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(modal?.getAttribute('data-visible'), 'false', 'Modal should close after successful save')
    const addCalls = calls.filter(c => c.name === 'memory-add')
    assert.equal(addCalls.length, 2)
    assert.equal(addCalls[0].body?.text, 'Initial draft v1')
    assert.equal(addCalls[1].body?.text, 'Updated draft v2')

    // 5. Verify root ActionFeedbackToast is NOT locked out after modal closes (even though Modal stayed mounted with visible="false").
    const askInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Ask memory')
    assert.ok(askInput)
    await React.act(async () => { setInputValue(askInput, 'What do you remember?') })
    const askBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Ask')
    assert.ok(askBtn)
    await React.act(async () => {
      clickBtn(askBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    const rootAlert = container.querySelector('[role="alert"]')
    assert.ok(rootAlert, 'Root ActionFeedbackToast must render after modal closes')
    assert.equal(rootAlert.textContent.includes('Ask failed outside modal'), true)
    assert.equal(modal?.querySelector('[role="alert"]'), null, 'Closed modal must not render a duplicate alert')

    // 6. Editing the Ask memory input clears its stale error banner immediately.
    await React.act(async () => { setInputValue(askInput, 'Updated question') })
    assert.equal(container.querySelector('[role="alert"]'), null, 'Editing Ask memory input must dismiss stale error banner')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Memory post-save reload runs even while initial load is in flight and discards stale responses', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let resolveFirstView!: (value: unknown) => void
  let viewCalls = 0
  const { ActionFeedbackProvider, ActionFeedbackToast, Memory } = loadMobileUiHarness(async (name) => {
    if (name === 'memory-view') {
      viewCalls += 1
      if (viewCalls === 1) {
        return new Promise((resolve) => { resolveFirstView = resolve })
      }
      return { entries: [{ scope: 'own', topic: null, text: 'Freshly saved entry' }] }
    }
    if (name === 'memory-add') return { ok: true }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Memory, { route: { params: { id: 'bot-1', name: 'Chief' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
    })
    assert.equal(viewCalls, 1, 'initial memory-view should be in flight')

    // Open Add and save while initial memory-view is still pending.
    const addBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Add')
    assert.ok(addBtn)
    await React.act(async () => { clickBtn(addBtn) })
    const textInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Text')
    assert.ok(textInput)
    await React.act(async () => { setInputValue(textInput, 'Freshly saved entry') })
    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')
    assert.ok(saveBtn)
    await React.act(async () => {
      clickBtn(saveBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    assert.equal(viewCalls, 2, 'post-save reload must not be skipped by dedupe while initial load is in flight')
    assert.ok(container.textContent.includes('Freshly saved entry'), 'new entry should be displayed from second load')

    // Now resolve the stale first memory-view response with empty entries -> must be ignored.
    await React.act(async () => {
      resolveFirstView({ entries: [] })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Freshly saved entry'), 'stale first response must not overwrite newer entries')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Memory applies newer successful reload even if a subsequent overlapping reload fails', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let resolveSecondView!: (value: unknown) => void
  let rejectThirdView!: (err: Error) => void
  let viewCalls = 0
  const { ActionFeedbackProvider, ActionFeedbackToast, Memory } = loadMobileUiHarness(async (name) => {
    if (name === 'memory-view') {
      viewCalls += 1
      if (viewCalls === 1) {
        return { entries: [{ scope: 'own', topic: null, text: 'Initial entry' }] }
      }
      if (viewCalls === 2) {
        return new Promise((resolve) => { resolveSecondView = resolve })
      }
      return new Promise((_resolve, reject) => { rejectThirdView = reject })
    }
    if (name === 'memory-add' || name === 'memory-forget') return { ok: true }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Memory, { route: { params: { id: 'bot-1', name: 'Chief' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Initial entry'))

    // Save a new entry -> triggers reload #2 (kept pending).
    const addBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Add')
    assert.ok(addBtn)
    await React.act(async () => { clickBtn(addBtn) })
    const textInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Text')
    assert.ok(textInput)
    await React.act(async () => { setInputValue(textInput, 'Saved entry') })
    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')
    assert.ok(saveBtn)
    await React.act(async () => {
      clickBtn(saveBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 2)

    // Trigger a third overlapping reload (via forget) while reload #2 is still in flight.
    const removeBtn = [...container.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Remove from memory')
    assert.ok(removeBtn)
    await React.act(async () => {
      clickBtn(removeBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 3)

    // Reload #2 succeeds with the saved entry, while reload #3 fails -> UI must still apply reload #2.
    await React.act(async () => {
      resolveSecondView({ entries: [{ scope: 'own', topic: null, text: 'Initial entry' }, { scope: 'own', topic: null, text: 'Saved entry' }] })
      rejectThirdView(new Error('Reload failed'))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Saved entry'), 'successful gen 2 response must be applied when gen 3 fails')
    assert.ok(container.querySelector('[role="alert"]')?.textContent.includes('Reload failed'), 'gen 3 error should still surface')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Memory.ask advances appliedLoadGen so an earlier in-flight memory-view cannot overwrite its view after a failed reload', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let resolveInitialView!: (value: unknown) => void
  let rejectSecondView!: (reason?: unknown) => void
  let viewCalls = 0
  const { ActionFeedbackProvider, ActionFeedbackToast, Memory } = loadMobileUiHarness(async (name) => {
    if (name === 'memory-view') {
      viewCalls += 1
      if (viewCalls === 1) return await new Promise((resolve) => { resolveInitialView = resolve })
      return await new Promise((_resolve, reject) => { rejectSecondView = reject })
    }
    if (name === 'memory-ask') {
      return {
        reply: 'Remembered it.',
        view: { entries: [{ scope: 'own', topic: null, text: 'Entry from ask' }] },
      }
    }
    if (name === 'memory-add') return { ok: true }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Memory, { route: { params: { id: 'bot-1', name: 'Chief' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 1)

    // Ask while initial memory-view is still in flight -> applies ask's newer view.
    const askInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Ask memory')
    assert.ok(askInput)
    await React.act(async () => { setInputValue(askInput, 'Remember this') })
    const askBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Ask')
    assert.ok(askBtn)
    await React.act(async () => {
      clickBtn(askBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Entry from ask'), 'Memory.ask should display its updated view')

    // Trigger a subsequent reload (via save) that fails.
    const addBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Add')
    assert.ok(addBtn)
    await React.act(async () => { clickBtn(addBtn) })
    const textInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Text')
    assert.ok(textInput)
    await React.act(async () => { setInputValue(textInput, 'Another entry') })
    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')
    assert.ok(saveBtn)
    await React.act(async () => {
      clickBtn(saveBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 2)

    await React.act(async () => {
      rejectSecondView(new Error('Reload failed'))
      await new Promise(resolve => setImmediate(resolve))
    })

    // Earlier initial memory-view finally resolves -> must NOT overwrite Memory.ask's view.
    await React.act(async () => {
      resolveInitialView({ entries: [{ scope: 'own', topic: null, text: 'Stale initial snapshot' }] })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Entry from ask'), 'Memory.ask view must remain visible')
    assert.equal(container.textContent.includes('Stale initial snapshot'), false, 'earlier in-flight memory-view must not overwrite Memory.ask view')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Memory.ask applies its view and reconciles when a concurrent save reload resolves while ask is in flight', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let resolveAsk!: (value: unknown) => void
  let resolveReconcileView!: (value: unknown) => void
  let viewCalls = 0
  const { ActionFeedbackProvider, ActionFeedbackToast, Memory } = loadMobileUiHarness(async (name) => {
    if (name === 'memory-view') {
      viewCalls += 1
      if (viewCalls === 1) return { entries: [{ scope: 'own', topic: null, text: 'Initial entry' }] }
      if (viewCalls === 2) {
        return {
          entries: [
            { scope: 'own', topic: null, text: 'Initial entry' },
            { scope: 'own', topic: null, text: 'Launch note' },
          ],
        }
      }
      return await new Promise((resolve) => { resolveReconcileView = resolve })
    }
    if (name === 'memory-ask') {
      return await new Promise((resolve) => { resolveAsk = resolve })
    }
    if (name === 'memory-add') return { ok: true }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Memory, { route: { params: { id: 'bot-1', name: 'Chief' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 1)

    // Start Memory.ask (remains in flight).
    const askInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Ask memory')
    assert.ok(askInput)
    await React.act(async () => { setInputValue(askInput, 'I prefer green tea') })
    const askBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Ask')
    assert.ok(askBtn)
    await React.act(async () => {
      clickBtn(askBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    // While ask is in flight, add & save another entry -> triggers memory-view #2 which resolves first.
    const addBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Add')
    assert.ok(addBtn)
    await React.act(async () => { clickBtn(addBtn) })
    const textInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Text')
    assert.ok(textInput)
    await React.act(async () => { setInputValue(textInput, 'Launch note') })
    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')
    assert.ok(saveBtn)
    await React.act(async () => {
      clickBtn(saveBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 2)
    assert.ok(container.textContent.includes('Launch note'), 'concurrent save reload should render Launch note')

    // Now memory-ask resolves with a pre-save snapshot -> must keep Launch note until the reconciling load() completes.
    await React.act(async () => {
      resolveAsk({
        reply: 'Remembered green tea.',
        view: {
          entries: [
            { scope: 'own', topic: null, text: 'Initial entry' },
            { scope: 'own', topic: null, text: 'Prefers green tea' },
          ],
        },
      })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Remembered green tea.'), 'ask reply should render')
    assert.ok(container.textContent.includes('Launch note'), 'concurrent save must not disappear while reconciling load is in flight')
    assert.equal(viewCalls, 3, 'a reconciling memory-view reload must run when a concurrent load occurred during ask')

    // Reconciling reload resolves with both updates.
    await React.act(async () => {
      resolveReconcileView({
        entries: [
          { scope: 'own', topic: null, text: 'Initial entry' },
          { scope: 'own', topic: null, text: 'Launch note' },
          { scope: 'own', topic: null, text: 'Prefers green tea' },
        ],
      })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Launch note'), 'reconciled view should keep concurrent save')
    assert.ok(container.textContent.includes('Prefers green tea'), 'reconciled view should keep ask update')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Memory.ask preserves concurrent save reload list when reconciling memory-view fails and merges on Retry', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let resolveAsk!: (value: unknown) => void
  let rejectReconcileView!: (reason?: unknown) => void
  let viewCalls = 0
  const { ActionFeedbackProvider, ActionFeedbackToast, Memory } = loadMobileUiHarness(async (name) => {
    if (name === 'memory-view') {
      viewCalls += 1
      if (viewCalls === 1) return { entries: [{ scope: 'own', topic: null, text: 'Initial entry' }] }
      if (viewCalls === 2) {
        return {
          entries: [
            { scope: 'own', topic: null, text: 'Initial entry' },
            { scope: 'own', topic: null, text: 'Launch note' },
          ],
        }
      }
      if (viewCalls === 3) {
        return await new Promise((_resolve, reject) => { rejectReconcileView = reject })
      }
      return {
        entries: [
          { scope: 'own', topic: null, text: 'Initial entry' },
          { scope: 'own', topic: null, text: 'Launch note' },
          { scope: 'own', topic: null, text: 'Prefers green tea' },
        ],
      }
    }
    if (name === 'memory-ask') {
      return await new Promise((resolve) => { resolveAsk = resolve })
    }
    if (name === 'memory-add') return { ok: true }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Memory, { route: { params: { id: 'bot-1', name: 'Chief' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 1)

    // Start Memory.ask (remains in flight).
    const askInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Ask memory')
    assert.ok(askInput)
    await React.act(async () => { setInputValue(askInput, 'I prefer green tea') })
    const askBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Ask')
    assert.ok(askBtn)
    await React.act(async () => {
      clickBtn(askBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    // While ask is in flight, add & save Launch note -> memory-view #2 resolves first.
    const addBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Add')
    assert.ok(addBtn)
    await React.act(async () => { clickBtn(addBtn) })
    const textInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Text')
    assert.ok(textInput)
    await React.act(async () => { setInputValue(textInput, 'Launch note') })
    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')
    assert.ok(saveBtn)
    await React.act(async () => {
      clickBtn(saveBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 2)
    assert.ok(container.textContent.includes('Launch note'))

    // memory-ask resolves with a pre-save snapshot (without Launch note) and triggers reconciling memory-view #3.
    await React.act(async () => {
      resolveAsk({
        reply: 'Remembered green tea.',
        view: {
          entries: [
            { scope: 'own', topic: null, text: 'Initial entry' },
            { scope: 'own', topic: null, text: 'Prefers green tea' },
          ],
        },
      })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 3)

    // Reconciling memory-view #3 fails -> Launch note must stay visible and Retry toast must appear.
    await React.act(async () => {
      rejectReconcileView(new Error('Reconcile failed'))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Launch note'), 'saved entry must remain visible when reconciling memory-view fails')
    assert.ok(container.textContent.includes('Remembered green tea.'), 'ask reply should remain visible')
    const alertBanner = container.querySelector('[role="alert"]')
    assert.ok(alertBanner && alertBanner.textContent.includes('Reconcile failed'), 'error banner should surface reconcile failure')

    // Tapping Retry re-runs memory-view (#4) and merges both updates.
    const retryBtn = [...alertBanner.querySelectorAll('button')].find(b => b.textContent === 'Retry')
    assert.ok(retryBtn)
    await React.act(async () => {
      clickBtn(retryBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 4)
    assert.ok(container.textContent.includes('Launch note'), 'retry should keep concurrent save')
    assert.ok(container.textContent.includes('Prefers green tea'), 'retry should bring in ask update')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Memory.ask defers view update while a concurrent reload is still in flight so a stale reload cannot flash and erase ask entries before Retry', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let resolveAsk!: (value: unknown) => void
  let resolveConcurrentView!: (value: unknown) => void
  let rejectReconcileView!: (reason?: unknown) => void
  let viewCalls = 0
  const { ActionFeedbackProvider, ActionFeedbackToast, Memory } = loadMobileUiHarness(async (name) => {
    if (name === 'memory-view') {
      viewCalls += 1
      if (viewCalls === 1) return { entries: [{ scope: 'own', topic: null, text: 'Initial entry' }] }
      if (viewCalls === 2) {
        return await new Promise((resolve) => { resolveConcurrentView = resolve })
      }
      if (viewCalls === 3) {
        return await new Promise((_resolve, reject) => { rejectReconcileView = reject })
      }
      return {
        entries: [
          { scope: 'own', topic: null, text: 'Initial entry' },
          { scope: 'own', topic: null, text: 'Launch note' },
          { scope: 'own', topic: null, text: 'Prefers green tea' },
        ],
      }
    }
    if (name === 'memory-ask') {
      return await new Promise((resolve) => { resolveAsk = resolve })
    }
    if (name === 'memory-add') return { ok: true }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Memory, { route: { params: { id: 'bot-1', name: 'Chief' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 1)

    // Start Memory.ask (remains in flight).
    const askInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Ask memory')
    assert.ok(askInput)
    await React.act(async () => { setInputValue(askInput, 'I prefer green tea') })
    const askBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Ask')
    assert.ok(askBtn)
    await React.act(async () => {
      clickBtn(askBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    // While ask is in flight, add & save Launch note -> memory-view #2 starts and stays in flight.
    const addBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Add')
    assert.ok(addBtn)
    await React.act(async () => { clickBtn(addBtn) })
    const textInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Text')
    assert.ok(textInput)
    await React.act(async () => { setInputValue(textInput, 'Launch note') })
    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')
    assert.ok(saveBtn)
    await React.act(async () => {
      clickBtn(saveBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 2)

    // memory-ask resolves while memory-view #2 is still in flight -> should defer view update to reconciling memory-view #3.
    await React.act(async () => {
      resolveAsk({
        reply: 'Remembered green tea.',
        view: {
          entries: [
            { scope: 'own', topic: null, text: 'Initial entry' },
            { scope: 'own', topic: null, text: 'Launch note' },
            { scope: 'own', topic: null, text: 'Prefers green tea' },
          ],
        },
      })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 3)
    assert.ok(container.textContent.includes('Remembered green tea.'), 'ask reply should render')
    assert.equal(container.textContent.includes('Prefers green tea'), false, 'should not prematurely apply ask view while concurrent reload is in flight')

    // Reconciling memory-view #3 fails FIRST -> Retry error banner appears.
    await React.act(async () => {
      rejectReconcileView(new Error('Reconcile failed'))
      await new Promise(resolve => setImmediate(resolve))
    })
    let alertBanner = container.querySelector('[role="alert"]')
    assert.ok(alertBanner && alertBanner.textContent.includes('Reconcile failed'), 'error banner should surface reconcile failure')

    // Older in-flight save reload memory-view #2 then resolves with [Initial entry, Launch note].
    // Because it is newer than the currently displayed view (#1), it should surface Launch note,
    // while #3's Retry banner MUST remain visible so the user can still reconcile Ask's update.
    await React.act(async () => {
      resolveConcurrentView({
        entries: [
          { scope: 'own', topic: null, text: 'Initial entry' },
          { scope: 'own', topic: null, text: 'Launch note' },
        ],
      })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Launch note'), 'in-flight save reload #2 newer than displayed view should surface Launch note when reconciling load #3 fails')
    assert.equal(container.textContent.includes('Prefers green tea'), false, 'ask entry still waits for Retry after reconciling load #3 failed')
    alertBanner = container.querySelector('[role="alert"]')
    assert.ok(alertBanner && alertBanner.textContent.includes('Reconcile failed'), 'older memory-view #2 succeeding must not dismiss reconciling #3 Retry banner')

    // Tapping Retry fetches the merged list (#4) and dismisses the banner.
    const retryBtn = [...alertBanner.querySelectorAll('button')].find(b => b.textContent === 'Retry')
    assert.ok(retryBtn)
    await React.act(async () => {
      clickBtn(retryBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 4)
    assert.ok(container.textContent.includes('Launch note'), 'retry should preserve Launch note')
    assert.ok(container.textContent.includes('Prefers green tea'), 'retry should include ask entry')
    assert.equal(container.querySelector('[role="alert"]'), null, 'successful Retry should dismiss the error banner')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('createAsyncActionController preserves newer dedupe:false failure and ignores stale older failures', async () => {
  const feedback = createFeedbackStore()
  const controller = createAsyncActionController({ ownerId: 'load-1', feedback })

  let resolveOld!: (v: string) => void
  let rejectNew!: (e: Error) => void
  let retryAttempts = 0

  const oldRun = controller.execute(
    () => new Promise<string>((resolve) => { resolveOld = resolve }),
    { dedupe: false },
  )
  const newRun = controller.execute(
    () => {
      retryAttempts += 1
      if (retryAttempts === 1) {
        return new Promise<string>((_resolve, reject) => { rejectNew = reject })
      }
      return Promise.resolve('reconciled')
    },
    { dedupe: false },
  )

  // Newer run fails first -> error + Retry banner shown.
  rejectNew(new Error('Reconcile failed'))
  const newRes = await newRun
  assert.equal(newRes.ok, false)
  assert.equal(controller.getState().error, 'Reconcile failed')
  assert.equal(controller.getState().canRetry, true)
  assert.equal(feedback.getSnapshot()?.message, 'Reconcile failed')

  // Older run then succeeds -> must NOT clear newer failure or dismiss Retry banner.
  resolveOld('stale')
  const oldRes = await oldRun
  assert.equal(oldRes.ok, true)
  assert.equal(controller.getState().error, 'Reconcile failed')
  assert.equal(controller.getState().canRetry, true)
  assert.equal(feedback.getSnapshot()?.message, 'Reconcile failed')

  // Retry executes a newer run that succeeds and clears the error banner.
  const retryRes = await controller.retry()
  assert.equal(retryRes.ok, true)
  assert.equal(retryRes.value, 'reconciled')
  assert.equal(controller.getState().error, null)
  assert.equal(controller.getState().canRetry, false)
  assert.equal(feedback.getSnapshot(), null)

  // Stale older failure after a newer success is suppressed when latestOnly: true (idempotent reads).
  let rejectStale!: (e: Error) => void
  const staleRun = controller.execute(
    () => new Promise<string>((_resolve, reject) => { rejectStale = reject }),
    { dedupe: false, latestOnly: true },
  )
  const freshRes = await controller.execute(() => Promise.resolve('fresh'), { dedupe: false, latestOnly: true })
  assert.equal(freshRes.ok, true)
  rejectStale(new Error('Stale error'))
  const staleRes = await staleRun
  assert.equal(staleRes.ok, false)
  assert.equal(controller.getState().error, null)
  assert.equal(feedback.getSnapshot(), null)
})

test('createAsyncActionController surfaces older failed write after newer concurrent write succeeds when latestOnly is false', async () => {
  const feedback = createFeedbackStore()
  const controller = createAsyncActionController({ ownerId: 'bot-edit', feedback })

  let rejectNameWrite!: (e: Error) => void
  const nameWrite = controller.execute(
    () => new Promise<string>((_resolve, reject) => { rejectNameWrite = reject }),
    { dedupe: false, showFeedback: false },
  )
  const colorWrite = await controller.execute(
    () => Promise.resolve('ok'),
    { dedupe: false, showFeedback: false },
  )
  assert.equal(colorWrite.ok, true)

  rejectNameWrite(new Error('Another Bot has this name.'))
  const nameRes = await nameWrite
  assert.equal(nameRes.ok, false)
  assert.equal(controller.getState().error, 'Another Bot has this name.')
})

test('BotEdit isolates once() delete-bot from in-flight run() mutations and surfaces out-of-order write errors', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let rejectSetMain!: (e: Error) => void
  let resolvePrivate!: (v: unknown) => void
  const calls: { name: string; body?: Record<string, unknown> }[] = []
  const bot = { id: 'bot-1', name: 'Chief', role: '', instructions: '', avatar: { shape: 'star' }, color: 'blue', private: false }
  const { ActionFeedbackProvider, BotEdit } = loadMobileUiHarness(
    async (name, body) => {
      calls.push({ name, body })
      if (name === 'set-main') return await new Promise((_res, rej) => { rejectSetMain = rej })
      if (name === 'update-bot') return await new Promise((res) => { resolvePrivate = res })
      if (name === 'delete-bot') return { ok: true }
      return { ok: true }
    },
    { bots: [bot], rooms: [], mainBotIds: [] },
  )

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(BotEdit, { route: { params: { botId: 'bot-1' } }, navigation: { goBack() {}, navigate() {} } }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })

    // Start two concurrent run() mutations: set-main (seq 1) and update-bot private (seq 2).
    const mainSwitch = [...container.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Main Bot')
    const privateSwitch = [...container.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Private')
    assert.ok(mainSwitch && privateSwitch)
    await React.act(async () => {
      clickBtn(mainSwitch)
      clickBtn(privateSwitch)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(calls.filter(c => c.name === 'set-main').length, 1)
    assert.equal(calls.filter(c => c.name === 'update-bot').length, 1)

    // While run() mutations are still in flight, confirming Delete Bot must NOT be skipped by shared inflight dedupe.
    const deleteBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Delete Bot')
    assert.ok(deleteBtn)
    assert.equal(deleteBtn.disabled, false, 'Delete Bot must remain enabled while an edit run() is in flight')
    await React.act(async () => {
      clickBtn(deleteBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(calls.filter(c => c.name === 'delete-bot').length, 1, 'delete-bot RPC must be sent even while run() is in flight')

    // Resolve seq 2 first, then reject seq 1 -> seq 1 error must NOT be swallowed by succeededSeq.
    await React.act(async () => {
      resolvePrivate({ ok: true })
      await new Promise(resolve => setImmediate(resolve))
    })
    await React.act(async () => {
      rejectSetMain(new Error('Main Bot change refused'))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Main Bot change refused'), 'older failed mutation must surface its error even after a newer mutation succeeded')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('useAsyncAction run/once do not invoke done() after reset() when Schedules switches botId', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let resolveCreate!: (v: unknown) => void
  let schedulesCalls = 0
  const { ActionFeedbackProvider, Schedules } = loadMobileUiHarness(async (name) => {
    if (name === 'schedules') {
      schedulesCalls += 1
      return { tasks: [], canPause: true }
    }
    if (name === 'schedule-create') {
      return await new Promise((resolve) => { resolveCreate = resolve })
    }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Schedules, { route: { params: { botId: 'bot-1', sessionId: 's-1', name: 'One' } }, navigation: { goBack() {} } }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(schedulesCalls, 1)

    const titleInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Morning briefing')
    const promptInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder')?.includes('Sum up'))
    assert.ok(titleInput && promptInput)
    await React.act(async () => {
      setInputValue(titleInput, 'Bot 1 task')
      setInputValue(promptInput, 'Check logs')
    })
    const createBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Create task')
    assert.ok(createBtn)
    await React.act(async () => {
      clickBtn(createBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    // Switch to bot-2 while bot-1's schedule-create is still in flight -> reset() runs.
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Schedules, { route: { params: { botId: 'bot-2', sessionId: 's-2', name: 'Two' } }, navigation: { goBack() {} } }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(schedulesCalls, 2)

    // User types a new title for bot-2, then bot-1's in-flight schedule-create resolves.
    const titleInput2 = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Morning briefing')
    assert.ok(titleInput2)
    await React.act(async () => { setInputValue(titleInput2, 'Bot 2 draft') })
    await React.act(async () => {
      resolveCreate({ ok: true })
      await new Promise(resolve => setImmediate(resolve))
    })

    assert.equal(titleInput2.value, 'Bot 2 draft', 'reset() must prevent stale done() from clearing new bot inputs')
    assert.equal(schedulesCalls, 2, 'reset() must prevent stale done() from triggering extra load()')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Updates background poll clears stale checkAction toast and manual Retry allocates fresh generation', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let checkCalls = 0
  const { ActionFeedbackProvider, ActionFeedbackToast, Updates } = loadMobileUiHarness(async (name) => {
    if (name === 'diagnostics') return { total: 0, entries: [] }
    if (name === 'update-check') {
      checkCalls += 1
      if (checkCalls === 1) {
        return { update: { current: '1.0.0', latest: '1.1.0', available: true, phase: 'installing' }, dsh: null }
      }
      if (checkCalls === 2) throw new Error('Check timed out')
      if (checkCalls === 3) {
        // pollAction succeeds -> advances appliedCheckGenRef to 3 and clears stale checkAction toast.
        return { update: { current: '1.0.0', latest: '1.1.0', available: true, phase: 'installing' }, dsh: null }
      }
      if (checkCalls === 4) throw new Error('Second check timed out')
      // Retry call (#5) allocates fresh gen = 5 > 3 and returns installed 1.2.0.
      return { update: { current: '1.0.0', latest: '1.2.0', installed: '1.2.0', available: false, phase: 'installed' }, dsh: null }
    }
    return { ok: true }
  })

  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  let pollCb: (() => void) | null = null
  ;(globalThis as any).setInterval = (cb: () => void) => {
    pollCb = cb
    return 77 as any
  }
  ;(globalThis as any).clearInterval = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    // 1. Initial check (#1) returns installing -> arms pollAction interval.
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Updates, { navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(checkCalls, 1)
    assert.ok(pollCb !== null, 'poll interval should be armed while installing')

    // 2. Manual Check for updates (#2) fails -> persistent Retry toast appears.
    const checkBtn = [...container.querySelectorAll('button')].find(b => b.textContent.includes('Check for updates'))
    assert.ok(checkBtn)
    await React.act(async () => {
      clickBtn(checkBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(checkCalls, 2)
    let alert = container.querySelector('[role="alert"]')
    assert.ok(alert && alert.textContent.includes('Check timed out'))

    // 3. Background pollAction (#3) succeeds -> advances appliedCheckGenRef to 3 and clears stale checkAction toast.
    await React.act(async () => {
      pollCb?.()
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(checkCalls, 3)
    assert.equal(container.querySelector('[role="alert"]'), null, 'newer pollAction success must clear stale checkAction toast')

    // 4. Another manual check (#4) fails -> tapping Retry allocates fresh gen = 5 and applies installed 1.2.0.
    const checkBtn2 = [...container.querySelectorAll('button')].find(b => b.textContent.includes('Check for updates'))
    assert.ok(checkBtn2)
    await React.act(async () => {
      clickBtn(checkBtn2)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(checkCalls, 4)
    alert = container.querySelector('[role="alert"]')
    assert.ok(alert && alert.textContent.includes('Second check timed out'))

    const retryBtn = [...alert.querySelectorAll('button')].find(b => b.textContent === 'Retry')
    assert.ok(retryBtn)
    await React.act(async () => {
      clickBtn(retryBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(checkCalls, 5)
    assert.ok(
      container.textContent.includes('Restart DSH to start using DS Bot 1.2.0.'),
      'Retry must allocate a fresh generation and apply the returned update state instead of discarding it',
    )
    assert.equal(container.querySelector('[role="alert"]'), null, 'successful Retry should dismiss error toast')
  } finally {
    ;(globalThis as any).setInterval = origSetInterval
    ;(globalThis as any).clearInterval = origClearInterval
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Updates older in-flight pollAction success cannot overwrite state or clear newer manual checkAction error', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let checkCalls = 0
  let resolvePoll2!: (v: unknown) => void
  let rejectManual3!: (err: unknown) => void
  let resolvePoll5!: (v: unknown) => void
  let resolveManual6!: (v: unknown) => void
  const { ActionFeedbackProvider, ActionFeedbackToast, Updates } = loadMobileUiHarness(async (name) => {
    if (name === 'diagnostics') return { total: 0, entries: [] }
    if (name === 'update-check') {
      checkCalls += 1
      if (checkCalls === 1) {
        return { update: { current: '1.0.0', latest: '1.1.0', available: true, phase: 'installing' }, dsh: null }
      }
      if (checkCalls === 2) {
        return new Promise((resolve) => { resolvePoll2 = resolve })
      }
      if (checkCalls === 3) {
        return new Promise((_resolve, reject) => { rejectManual3 = reject })
      }
      if (checkCalls === 4) {
        // Retry of manual check (#4) succeeds and stays installing so we can test in-flight poll before manual settles.
        return { update: { current: '1.0.0', latest: '1.1.0', available: true, phase: 'installing' }, dsh: null }
      }
      if (checkCalls === 5) {
        return new Promise((resolve) => { resolvePoll5 = resolve })
      }
      return new Promise((resolve) => { resolveManual6 = resolve })
    }
    return { ok: true }
  })

  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  let pollCb: (() => void) | null = null
  ;(globalThis as any).setInterval = (cb: () => void) => {
    pollCb = cb
    return 78 as any
  }
  ;(globalThis as any).clearInterval = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    // 1. Initial check (#1) returns installing -> arms pollAction interval.
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Updates, { navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(checkCalls, 1)
    assert.ok(pollCb !== null)

    // 2. Background poll (#2) starts and stays in flight.
    await React.act(async () => {
      pollCb?.()
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(checkCalls, 2)

    // 3. Newer manual check (#3) starts while poll #2 is still in flight, then fails.
    const checkBtn = [...container.querySelectorAll('button')].find(b => b.textContent.includes('Check for updates'))
    assert.ok(checkBtn)
    await React.act(async () => {
      clickBtn(checkBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(checkCalls, 3)

    await React.act(async () => {
      rejectManual3(new Error('Manual check failed'))
      await new Promise(resolve => setImmediate(resolve))
    })
    let alert = container.querySelector('[role="alert"]')
    assert.ok(alert && alert.textContent.includes('Manual check failed'), 'manual check failure toast should be visible')

    // 4. Older poll (#2) now resolves with a stale snapshot -> must NOT overwrite UI or clear manual check error/Retry.
    await React.act(async () => {
      resolvePoll2({ update: { current: '1.0.0', latest: '1.1.0', installed: '1.1.0', available: false, phase: 'installed' }, dsh: null })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(
      container.textContent.includes('Updating DS Bot…'),
      'older pollAction response must not overwrite state after newer manual checkAction failed',
    )
    assert.ok(
      !container.textContent.includes('Restart DSH to start using DS Bot 1.1.0.'),
      'stale pollAction state must be discarded',
    )
    alert = container.querySelector('[role="alert"]')
    assert.ok(alert && alert.textContent.includes('Manual check failed'), 'older pollAction success must not clear newer manual checkAction error toast')
    const retryBtn = [...alert.querySelectorAll('button')].find(b => b.textContent === 'Retry')
    assert.ok(retryBtn, 'Retry button for newer manual checkAction must remain available')

    // 5. Tapping Retry (#4) succeeds and dismisses the error toast.
    await React.act(async () => {
      clickBtn(retryBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(checkCalls, 4)
    assert.equal(container.querySelector('[role="alert"]'), null, 'successful Retry should dismiss error toast')

    // 6. Older poll (#5) resolves while newer manual check (#6) is still in flight -> must also be discarded.
    await React.act(async () => {
      pollCb?.()
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(checkCalls, 5)
    const checkBtn2 = [...container.querySelectorAll('button')].find(b => b.textContent.includes('Check for updates'))
    assert.ok(checkBtn2)
    await React.act(async () => {
      clickBtn(checkBtn2)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(checkCalls, 6)

    await React.act(async () => {
      resolvePoll5({ update: { current: '1.0.0', latest: '1.1.0', installed: '1.1.0', available: false, phase: 'installed' }, dsh: null })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(
      container.textContent.includes('Updating DS Bot…'),
      'older pollAction response must not overwrite state while a newer manual checkAction is in flight',
    )

    await React.act(async () => {
      resolveManual6({ update: { current: '1.0.0', latest: '1.2.0', installed: '1.2.0', available: false, phase: 'installed' }, dsh: null })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(
      container.textContent.includes('Restart DSH to start using DS Bot 1.2.0.'),
      'newer manual checkAction response should apply normally',
    )
  } finally {
    ;(globalThis as any).setInterval = origSetInterval
    ;(globalThis as any).clearInterval = origClearInterval
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Memory.ask ignores stale response after switching botId/roomId owner', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let resolveBot1Ask!: (value: unknown) => void
  let viewCalls = 0
  const { ActionFeedbackProvider, ActionFeedbackToast, Memory } = loadMobileUiHarness(async (name, body) => {
    if (name === 'memory-view') {
      viewCalls += 1
      const botId = (body as { botId?: string } | undefined)?.botId
      return { entries: [{ scope: 'own', topic: null, text: botId === 'bot-2' ? 'Bot 2 entry' : 'Bot 1 entry' }] }
    }
    if (name === 'memory-ask') {
      return await new Promise((resolve) => { resolveBot1Ask = resolve })
    }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Memory, { route: { params: { id: 'bot-1', name: 'Bot One' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 1)
    assert.ok(container.textContent.includes('Bot 1 entry'))

    // Start ask on bot-1.
    const askInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Ask memory')
    assert.ok(askInput)
    await React.act(async () => { setInputValue(askInput, 'Bot 1 question') })
    const askBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Ask')
    assert.ok(askBtn)
    await React.act(async () => {
      clickBtn(askBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    // Switch to bot-2 before bot-1's ask resolves.
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Memory, { route: { params: { id: 'bot-2', name: 'Bot Two' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(viewCalls, 2)
    assert.ok(container.textContent.includes('Bot 2 entry'))

    // Stale bot-1 ask resolves -> must not overwrite bot-2's answer, view, or trigger another load.
    await React.act(async () => {
      resolveBot1Ask({
        reply: 'Bot 1 stale reply',
        view: { entries: [{ scope: 'own', topic: null, text: 'Bot 1 stale entry' }] },
      })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Bot 2 entry'), 'bot-2 view must remain intact')
    assert.equal(container.textContent.includes('Bot 1 stale entry'), false, 'stale bot-1 ask view must not overwrite bot-2')
    assert.equal(container.textContent.includes('Bot 1 stale reply'), false, 'stale bot-1 ask reply must not appear on bot-2')
    assert.equal(viewCalls, 2, 'stale bot-1 ask must not trigger an extra reload on bot-2')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Schedules renders inline error without duplicate feedback banner and clears error on form edit', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  const { ActionFeedbackProvider, ActionFeedbackToast, Schedules } = loadMobileUiHarness(async (name) => {
    if (name === 'schedules') return { tasks: [], canPause: true }
    if (name === 'schedule-create') throw new Error('Invalid schedule')
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Schedules, { route: { params: { botId: 'bot-1', sessionId: 's-1', name: 'Chief' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })

    const titleInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Morning briefing')
    const promptInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder')?.includes('Sum up'))
    assert.ok(titleInput && promptInput)
    await React.act(async () => {
      setInputValue(titleInput, 'Daily digest')
      setInputValue(promptInput, 'Summarize updates')
    })

    const createBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Create task')
    assert.ok(createBtn)
    await React.act(async () => {
      clickBtn(createBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    assert.ok(container.textContent.includes('Invalid schedule'), 'inline error text should render')
    assert.equal(container.querySelector('[role="alert"]'), null, 'Schedules must not emit a duplicate bottom banner alongside inline error')

    await React.act(async () => { setInputValue(titleInput, 'Evening digest') })
    assert.equal(container.textContent.includes('Invalid schedule'), false, 'editing form input should clear stale inline error')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('modal toast mount/unmount keeps FeedbackContext stable and preserves unrelated error banners', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  const { ActionFeedbackProvider, ActionFeedbackToast, useActionFeedback, useAsyncAction } = loadMobileUiHarness(
    async () => { throw new Error('Network failed') },
  )

  const seenContexts: unknown[] = []
  let latestAction: any = null

  function ScreenConsumer() {
    seenContexts.push(useActionFeedback())
    latestAction = useAsyncAction()
    return null
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(ScreenConsumer),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
    })

    await React.act(async () => {
      await latestAction.once('memory-forget')
    })
    const store = (seenContexts[0] as any).store
    assert.equal(store.getSnapshot()?.message, 'Network failed')
    assert.ok(container.querySelector('[role="alert"]'), 'Root toast should render error banner')

    // Mount modal toast (increments modalHostCount) -> FeedbackContext identity stays stable & banner persists.
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(ScreenConsumer),
        React.createElement(ActionFeedbackToast, { inModal: false }),
        React.createElement(ActionFeedbackToast, { inModal: true }),
      ))
    })

    assert.equal(seenContexts[0], seenContexts[seenContexts.length - 1], 'FeedbackContext identity must remain stable when modalHostCount changes')
    assert.equal(store.getSnapshot()?.message, 'Network failed', 'mounting a modal toast must not clear unrelated error banners')
    assert.equal(container.querySelectorAll('[role="alert"]').length, 1, 'root toast yields to modal toast so no duplicate renders')

    // Toggle modal toast inactive (active=false) -> releases modalHostCount and restores root toast.
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(ScreenConsumer),
        React.createElement(ActionFeedbackToast, { inModal: false }),
        React.createElement(ActionFeedbackToast, { inModal: true, active: false }),
      ))
    })
    assert.equal(container.querySelectorAll('[role="alert"]').length, 1, 'root toast resumes when modal host becomes inactive')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('clearError keeps failedSeq monotonic so an older in-flight dedupe:false failure cannot resurrect a cleared error', async () => {
  const feedback = createFeedbackStore()
  const ctrl = createAsyncActionController({ ownerId: 'new-group', feedback })

  let rejectFirst!: (reason: unknown) => void
  let rejectSecond!: (reason: unknown) => void

  const first = ctrl.execute(() => new Promise((_res, rej) => { rejectFirst = rej }), { dedupe: false })
  const second = ctrl.execute(() => new Promise((_res, rej) => { rejectSecond = rej }), { dedupe: false })

  rejectSecond(new Error('Second failed'))
  await second
  assert.equal(ctrl.getState().error, 'Second failed')
  assert.equal(feedback.getSnapshot()?.message, 'Second failed')

  // User edits form -> clearError()
  ctrl.clearError()
  assert.equal(ctrl.getState().error, null)
  assert.equal(ctrl.getState().canRetry, false)
  assert.equal(feedback.getSnapshot(), null)

  // Older request #1 now rejects -> must NOT resurrect the cleared error or feedback banner.
  rejectFirst(new Error('Older first failed'))
  await first
  assert.equal(ctrl.getState().error, null, 'older failure after clearError must not resurrect error')
  assert.equal(ctrl.getState().canRetry, false)
  assert.equal(feedback.getSnapshot(), null, 'older failure after clearError must not re-show banner')
})

test('useAsyncAction disposes on unmount so in-flight failures do not show root banners or allow stale Retry', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let rejectReq!: (reason: unknown) => void
  let callCount = 0
  const { ActionFeedbackProvider, ActionFeedbackToast, useAsyncAction } = loadMobileUiHarness(async () => {
    callCount += 1
    return await new Promise((_res, rej) => { rejectReq = rej })
  })

  let capturedAction: any = null
  function TransientScreen() {
    capturedAction = useAsyncAction()
    React.useEffect(() => {
      void capturedAction.once('update-check')
    }, [])
    return null
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(TransientScreen),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(callCount, 1)

    // Unmount TransientScreen while update-check is still in flight.
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
    })

    // In-flight request now rejects -> must NOT pop up a root error banner.
    await React.act(async () => {
      rejectReq(new Error('Offline'))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(container.querySelector('[role="alert"]'), null, 'unmounted screen rejection must not show root error toast')

    // Calling retry on disposed action is a no-op.
    const retryRes = await capturedAction.retry()
    assert.deepEqual(retryRes, { ok: false, skipped: true })
    assert.equal(callCount, 1)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('ActionFeedbackToast leaves card non-accessible so Retry/Dismiss stay focusable and does not re-announce on modal switch', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  const { ActionFeedbackProvider, ActionFeedbackToast, useAsyncAction, announcements } = loadMobileUiHarness(
    async () => { throw new Error('Save failed') },
  )

  let latestAction: any = null
  function Trigger() {
    latestAction = useAsyncAction()
    return null
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Trigger),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
    })
    await React.act(async () => {
      await latestAction.once('memory-add')
    })

    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert)
    assert.equal(alert.getAttribute('data-accessible'), null, 'alert card must not set accessible=true (blocks VoiceOver child focus)')
    assert.equal(announcements.length, 1)

    // Switching the same notice.id to a modal host must not re-announce it.
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Trigger),
        React.createElement(ActionFeedbackToast, { inModal: false }),
        React.createElement(ActionFeedbackToast, { inModal: true }),
      ))
    })
    assert.equal(announcements.length, 1, 'same notice.id moving between root and modal toast must not re-announce')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Memory owner switch clears previous error banner and ignores in-flight ask failure from old owner', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let rejectBot1Ask!: (reason: unknown) => void
  const askTargets: string[] = []
  const { ActionFeedbackProvider, ActionFeedbackToast, Memory } = loadMobileUiHarness(async (name, body) => {
    if (name === 'memory-view') {
      const botId = (body as { botId?: string } | undefined)?.botId
      return { entries: [{ scope: 'own', topic: null, text: botId === 'bot-2' ? 'Bot 2 entry' : 'Bot 1 entry' }] }
    }
    if (name === 'memory-ask') {
      askTargets.push(String((body as { botId?: string } | undefined)?.botId ?? ''))
      return await new Promise((_res, rej) => { rejectBot1Ask = rej })
    }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Memory, { route: { params: { id: 'bot-1', name: 'Bot One' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })

    // Trigger memory-ask on bot-1.
    const askInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Ask memory')
    assert.ok(askInput)
    await React.act(async () => { setInputValue(askInput, 'Question for bot 1') })
    const askBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Ask')
    assert.ok(askBtn)
    await React.act(async () => {
      clickBtn(askBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.deepEqual(askTargets, ['bot-1'])

    // Switch to bot-2 while bot-1 ask is in flight.
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Memory, { route: { params: { id: 'bot-2', name: 'Bot Two' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Bot 2 entry'))

    // Bot-1 ask rejects after owner switch -> must NOT show error banner or Retry on bot-2.
    await React.act(async () => {
      rejectBot1Ask(new Error('Bot 1 ask timed out'))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(container.querySelector('[role="alert"]'), null, 'old owner ask rejection must not show banner on new owner')
    assert.deepEqual(askTargets, ['bot-1'])
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Schedules isolates mutateAction error from New task form and clears it on successful create', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let failCreate = true
  const { ActionFeedbackProvider, ActionFeedbackToast, Schedules } = loadMobileUiHarness(async (name) => {
    if (name === 'schedules') {
      return { tasks: [{ id: 't1', botId: 'bot-1', sessionId: 's-1', title: 'Morning sync', kind: 'daily', time: '09:00', status: 'active' }], canPause: true }
    }
    if (name === 'schedule-delete') throw new Error('Delete failed')
    if (name === 'schedule-create') {
      if (failCreate) throw new Error('Create failed')
      return { ok: true }
    }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Schedules, { route: { params: { botId: 'bot-1', sessionId: 's-1', name: 'Chief' } }, navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })

    // Trigger schedule-delete failure.
    const deleteBtn = [...container.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Delete task')
    assert.ok(deleteBtn)
    await React.act(async () => {
      clickBtn(deleteBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Delete failed'))

    // Trigger schedule-create failure too.
    const titleInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Morning briefing')
    const promptInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder')?.includes('Sum up'))
    assert.ok(titleInput && promptInput)
    await React.act(async () => {
      setInputValue(titleInput, 'Daily digest')
      setInputValue(promptInput, 'Summarize updates')
    })
    const createBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Create task')
    assert.ok(createBtn)
    await React.act(async () => {
      clickBtn(createBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Create failed'))

    // Editing form clears createAction.error without hiding/resurrecting create error.
    await React.act(async () => { setInputValue(titleInput, 'Evening digest') })
    assert.equal(container.textContent.includes('Create failed'), false)

    // Succeeding at create clears stale mutateAction.error too.
    failCreate = false
    await React.act(async () => {
      clickBtn(createBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(container.textContent.includes('Delete failed'), false, 'successful create should clear stale mutateAction error')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Updates disables install row while phase is installing and polls until installed', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let checkCount = 0
  let installed = false
  let resolvePoll: ((value: unknown) => void) | null = null
  const { ActionFeedbackProvider, ActionFeedbackToast, Updates } = loadMobileUiHarness(async (name) => {
    if (name === 'diagnostics') return { total: 0, entries: [] }
    if (name === 'update-install') {
      return { current: '1.0.0', latest: '1.1.0', available: true, phase: 'installing' }
    }
    if (name === 'update-check') {
      checkCount += 1
      if (installed) {
        return new Promise((resolve) => {
          resolvePoll = resolve
        })
      }
      if (checkCount === 1) return { update: { current: '1.0.0', latest: '1.1.0', available: true, phase: 'idle' }, dsh: null }
      // Second check (immediately after install) still installing; third check (from poll) completes.
      installed = true
      return { update: { current: '1.0.0', latest: '1.1.0', available: true, phase: 'installing' }, dsh: null }
    }
    return { ok: true }
  })

  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  let pollCb: (() => void) | null = null
  let cleared = false
  ;(globalThis as any).setInterval = (cb: () => void) => {
    pollCb = cb
    return 42 as any
  }
  ;(globalThis as any).clearInterval = () => { cleared = true }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Updates, { navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })

    const installBtn = [...container.querySelectorAll('button')].find(b => b.textContent.includes('Install update'))
    assert.ok(installBtn)
    await React.act(async () => {
      clickBtn(installBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    // While phase === 'installing', the install row is non-interactive (rendered as disabled View, not a Pressable button) and polling is armed.
    assert.ok(container.textContent.includes('Updating DS Bot…'), 'install row should show Updating DS Bot… while phase is installing')
    const installBtnsWhileInstalling = [...container.querySelectorAll('button')].filter(b => b.textContent.includes('Install update') || b.textContent.includes('Updating DS Bot…'))
    assert.equal(installBtnsWhileInstalling.length, 0, 'install row must not be interactive while phase is installing')
    assert.ok(pollCb !== null, 'polling interval should be armed while installing')

    // Trigger poll tick -> while background poll is in flight, manual Check for updates row must stay idle (no busy flash).
    await React.act(async () => {
      pollCb?.()
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(resolvePoll !== null, 'background poll should have started update-check')
    assert.equal(container.textContent.includes('Checking for updates…'), false, 'background poll must not flash manual Check for updates row as busy')
    const checkBtnDuringPoll = [...container.querySelectorAll('button')].find(b => b.textContent.includes('Check for updates'))
    assert.ok(checkBtnDuringPoll, 'Check for updates row should remain interactive during background poll')

    // Complete poll -> transitions to installed and stops polling.
    await React.act(async () => {
      resolvePoll?.({ update: { current: '1.0.0', latest: '1.1.0', installed: '1.1.0', available: false, phase: 'installed' }, dsh: null })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('Restart DSH to start using DS Bot 1.1.0.'))
    assert.equal(cleared, true, 'polling interval must be cleared once installation finishes')
  } finally {
    ;(globalThis as any).setInterval = origSetInterval
    ;(globalThis as any).clearInterval = origClearInterval
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('createAsyncActionController surfaceAfterDispose routes unmount write errors to feedback or fallback while honoring reset()', async () => {
  const feedback = createFeedbackStore()
  const controller = createAsyncActionController({
    ownerId: 'write-owner',
    feedback,
    translateError: (msg) => (msg === 'Name already taken' ? '名称已被占用' : msg),
  })

  // 1. In-flight write rejects after unmount dispose() -> surfaces translated global toast without ownerId/onRetry.
  let rejectWrite!: (err: unknown) => void
  const p1 = controller.execute(
    () => new Promise((_, reject) => { rejectWrite = reject }),
    { showFeedback: false, surfaceAfterDispose: true },
  )
  controller.dispose()
  rejectWrite(new Error('Name already taken'))
  const res1 = await p1
  assert.equal(res1.ok, false)
  assert.equal(res1.error, '名称已被占用')
  const notice = feedback.getSnapshot()
  assert.ok(notice, 'unmounted mutation rejection must surface global feedback banner')
  assert.equal(notice.tone, 'error')
  assert.equal(notice.message, '名称已被占用')
  assert.equal(notice.ownerId, undefined, 'unmounted banner must not be tied to disposed ownerId')
  assert.equal(notice.onRetry, undefined, 'unmounted banner must not expose stale Retry closure')

  // 2. Unlock cancel after dispose() stays silent.
  feedback.dismiss()
  controller.activate()
  let rejectCancel!: (err: unknown) => void
  const p2 = controller.execute(
    () => new Promise((_, reject) => { rejectCancel = reject }),
    { showFeedback: false, surfaceAfterDispose: true },
  )
  controller.dispose()
  rejectCancel({ code: 'unlock/canceled', message: 'Canceled' })
  const res2 = await p2
  assert.equal(res2.canceled, true)
  assert.equal(feedback.getSnapshot(), null, 'unlock/canceled after dispose must stay silent')

  // 3. Reset-invalidated write (owner switch) stays silent even if later disposed.
  controller.activate()
  let rejectReset!: (err: unknown) => void
  const p3 = controller.execute(
    () => new Promise((_, reject) => { rejectReset = reject }),
    { showFeedback: false, surfaceAfterDispose: true },
  )
  controller.reset()
  controller.dispose()
  rejectReset(new Error('Stale owner error'))
  const res3 = await p3
  assert.equal(res3.skipped, true)
  assert.equal(feedback.getSnapshot(), null, 'reset-invalidated write must not surface after dispose')

  // 4. Without a FeedbackStore, falls back to onUnmountedError.
  const fallbackMessages: string[] = []
  const noStoreController = createAsyncActionController({
    ownerId: 'no-store',
    feedback: null,
    onUnmountedError: (msg) => fallbackMessages.push(msg),
  })
  let rejectFallback!: (err: unknown) => void
  const p4 = noStoreController.execute(
    () => new Promise((_, reject) => { rejectFallback = reject }),
    { showFeedback: false, surfaceAfterDispose: true },
  )
  noStoreController.dispose()
  rejectFallback(new Error('Host offline'))
  await p4
  assert.deepEqual(fallbackMessages, ['Host offline'])
})

test('useAsyncAction localizes errors via t() and falls back to Alert.alert when unmounted without provider', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let rejectWrite!: (err: unknown) => void
  const dict: Record<string, string> = {
    'Host is read-only': '主机处于只读模式',
    'Not saved': '未保存',
  }
  const { ActionFeedbackProvider, ActionFeedbackToast, useAsyncAction, alerts } = loadMobileUiHarness(
    () => new Promise((_, reject) => { rejectWrite = reject }),
    undefined,
    { translate: (s) => dict[s] ?? s },
  )

  let latestAction: any = null
  function Harness() {
    latestAction = useAsyncAction({ showFeedback: false, surfaceAfterDispose: true })
    return React.createElement('div', { 'data-testid': 'err' }, latestAction.error ?? '')
  }

  // Case A: Mounted with provider -> translates inline error via t(), and unmounted rejection surfaces translated banner.
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Harness),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
    })
    let pending!: Promise<unknown>
    await React.act(async () => {
      pending = latestAction.run('update-bot', { id: 'b1' })
    })
    await React.act(async () => {
      rejectWrite(new Error('Host is read-only'))
      await pending
    })
    assert.equal(container.querySelector('[data-testid="err"]')?.textContent, '主机处于只读模式')

    // Now trigger another write, unmount Harness (keeping provider + root toast mounted), then reject.
    await React.act(async () => {
      pending = latestAction.run('update-bot', { id: 'b1' })
    })
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
    })
    await React.act(async () => {
      rejectWrite(new Error('Host is read-only'))
      await pending
    })
    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'unmounted write error must render in root ActionFeedbackToast')
    assert.ok(alert.textContent.includes('主机处于只读模式'))
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }

  // Case B: No ActionFeedbackProvider -> unmounted write rejection falls back to Alert.alert(t('Not saved'), t(msg)).
  const container2 = document.createElement('div')
  document.body.appendChild(container2)
  const root2 = createRoot(container2)
  try {
    await React.act(async () => {
      root2.render(React.createElement(Harness))
    })
    let pending!: Promise<unknown>
    await React.act(async () => {
      pending = latestAction.run('update-bot', { id: 'b1' })
    })
    await React.act(async () => {
      root2.unmount()
    })
    rejectWrite(new Error('Host is read-only'))
    await pending
    assert.deepEqual(alerts, [{ title: '未保存', message: '主机处于只读模式' }])
  } finally {
    container2.remove()
  }
})

test('BotEdit disables Delete Bot while duplicate-bot is in flight', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  const calls: string[] = []
  let resolveDuplicate!: (value: unknown) => void
  const { ActionFeedbackProvider, BotEdit } = loadMobileUiHarness(
    (name) => {
      calls.push(name)
      if (name === 'duplicate-bot') return new Promise((resolve) => { resolveDuplicate = resolve })
      return Promise.resolve({ ok: true })
    },
    { bots: [{ id: 'b1', name: 'Alpha', role: 'Dev', color: 'blue', avatar: { shape: 'star' } }], rooms: [] },
  )

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(BotEdit, { route: { params: { botId: 'b1' } }, navigation: { goBack() {}, navigate() {} } }),
      ))
    })
    const dupBtn = [...container.querySelectorAll('button')].find(b => b.textContent.includes('Duplicate'))
    assert.ok(dupBtn)
    await React.act(async () => {
      clickBtn(dupBtn)
    })
    assert.deepEqual(calls, ['duplicate-bot'])

    const delBtn = [...container.querySelectorAll('button')].find(b => b.textContent.includes('Delete Bot'))
    assert.ok(delBtn)
    assert.equal(delBtn.hasAttribute('disabled'), true, 'Delete Bot must be disabled while duplicate-bot is in flight')
    await React.act(async () => {
      clickBtn(delBtn)
    })
    assert.deepEqual(calls, ['duplicate-bot'], 'delete-bot must not fire concurrently with duplicate-bot')

    await React.act(async () => {
      resolveDuplicate({ id: 'b2' })
      await new Promise(resolve => setImmediate(resolve))
    })
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Updates suppresses stale manual update-check rejection after a newer background poll succeeds', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let checkCall = 0
  let rejectManualCheck!: (err: unknown) => void
  let resolvePollCheck!: (value: unknown) => void
  const { ActionFeedbackProvider, ActionFeedbackToast, Updates } = loadMobileUiHarness((name) => {
    if (name === 'diagnostics') return Promise.resolve({ total: 0, entries: [] })
    if (name === 'update-check') {
      checkCall += 1
      if (checkCall === 1) {
        return Promise.resolve({ update: { current: '1.0.0', latest: '1.1.0', available: true, phase: 'installing' }, dsh: null })
      }
      if (checkCall === 2) {
        return new Promise((_, reject) => { rejectManualCheck = reject })
      }
      return new Promise((resolve) => { resolvePollCheck = resolve })
    }
    return Promise.resolve({ ok: true })
  })

  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  let pollCb: (() => void) | null = null
  ;(globalThis as any).setInterval = (cb: () => void) => {
    pollCb = cb
    return 99 as any
  }
  ;(globalThis as any).clearInterval = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Updates, { navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })

    // Start manual check (gen N) while installing.
    const checkBtn = [...container.querySelectorAll('button')].find(b => b.textContent.includes('Check for updates'))
    assert.ok(checkBtn)
    await React.act(async () => {
      clickBtn(checkBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    // Newer poll (gen N + 1) starts and succeeds first.
    await React.act(async () => {
      pollCb?.()
      await new Promise(resolve => setImmediate(resolve))
    })
    await React.act(async () => {
      resolvePollCheck({ update: { current: '1.0.0', latest: '1.1.0', installed: '1.1.0', available: false, phase: 'installed' }, dsh: null })
      await new Promise(resolve => setImmediate(resolve))
    })

    // Superseded manual check (gen N) now rejects -> must NOT show an error toast.
    await React.act(async () => {
      rejectManualCheck(new Error('Timed out'))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(container.querySelector('[role="alert"]'), null, 'stale manual update-check failure must not show toast after newer poll succeeded')
  } finally {
    ;(globalThis as any).setInterval = origSetInterval
    ;(globalThis as any).clearInterval = origClearInterval
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('BottomSheet mounts ActionFeedbackToast inModal active={visible} inside KeyboardAvoidingView', () => {
  const src = readFileSync(new URL('./bottom-sheet.tsx', import.meta.url), 'utf8')
  assert.match(src, /import\s*\{\s*ActionFeedbackToast\s*\}\s*from\s*'\.\/action-feedback\.tsx'/)
  assert.match(src, /<KeyboardAvoidingView[\s\S]*<ActionFeedbackToast\s+inModal\s+active=\{visible\}[\s\S]*\/>[\s\S]*<\/KeyboardAvoidingView>/)
})

test('createAsyncActionController reset() and dispose()/activate() clear abandoned runs so busy unlocks and deduped actions run', async () => {
  const feedback = createFeedbackStore()
  const controller = createAsyncActionController({ ownerId: 'reset-active-runs', feedback })

  // 1. reset() while a dedupe: true run is in flight clears busy and lets a new dedupe: true run start immediately.
  let resolveOld!: (v: string) => void
  let resolveNew!: (v: string) => void
  const oldRun = controller.execute(
    () => new Promise<string>((resolve) => { resolveOld = resolve }),
    { dedupe: true },
  )
  assert.equal(controller.getState().busy, true)

  controller.reset()
  assert.equal(controller.getState().busy, false, 'reset() must clear busy immediately even while abandoned run is pending')

  const newRun = controller.execute(
    () => new Promise<string>((resolve) => { resolveNew = resolve }),
    { dedupe: true },
  )
  assert.equal(controller.getState().busy, true, 'new deduped run must start immediately after reset()')

  // Abandoned run settling later must NOT clear the new run's busy state.
  resolveOld('old')
  assert.deepEqual(await oldRun, { ok: false, skipped: true })
  assert.equal(controller.getState().busy, true, 'settling abandoned run must not clear active new run busy state')

  resolveNew('fresh')
  assert.deepEqual(await newRun, { ok: true, value: 'fresh' })
  assert.equal(controller.getState().busy, false)

  // 2. dispose() + activate() (StrictMode / Activity remount) while a dedupe: true run is in flight also unlocks busy and dedupe.
  let resolveDisposed!: (v: string) => void
  const disposedRun = controller.execute(
    () => new Promise<string>((resolve) => { resolveDisposed = resolve }),
    { dedupe: true },
  )
  assert.equal(controller.getState().busy, true)

  controller.dispose()
  controller.activate()
  assert.equal(controller.getState().busy, false, 'dispose()+activate() must clear abandoned in-flight busy state')

  const reactivatedRes = await controller.execute(() => Promise.resolve('after-activate'), { dedupe: true })
  assert.deepEqual(reactivatedRes, { ok: true, value: 'after-activate' })

  resolveDisposed('stale')
  assert.deepEqual(await disposedRun, { ok: false, skipped: true })
  assert.equal(controller.getState().busy, false)
})

test('createAsyncActionController does not catch synchronous onSuccess errors as retryable action failures', async () => {
  const feedback = createFeedbackStore()
  const controller = createAsyncActionController({ ownerId: 'onsuccess-throw', feedback })
  let taskCalls = 0

  await assert.rejects(
    () => controller.execute(
      async () => {
        taskCalls += 1
        return 'committed'
      },
      { retryable: true },
      () => {
        throw new Error('post-success UI bug')
      },
    ),
    /post-success UI bug/,
  )

  assert.equal(taskCalls, 1)
  assert.equal(controller.getState().busy, false)
  assert.equal(controller.getState().error, null, 'onSuccess error must not be recorded as a host action error')
  assert.equal(controller.getState().canRetry, false, 'onSuccess error must not arm Retry for an already-committed task')
  assert.equal(feedback.getSnapshot(), null, 'onSuccess error must not emit an error toast with Retry')
  assert.deepEqual(await controller.retry(), { ok: false, skipped: true })
  assert.equal(taskCalls, 1)
})

test('ActionFeedbackToast renders only in the topmost active modal host when multiple modal sheets are open', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  const { ActionFeedbackProvider, ActionFeedbackToast, useAsyncAction } = loadMobileUiHarness(
    async () => { throw new Error('Stacked modal failure') },
  )

  let latestAction: any = null
  function Trigger() {
    latestAction = useAsyncAction()
    return null
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const renderModals = ({ modalA, modalB }: { modalA: boolean; modalB: boolean }) => root.render(
    React.createElement(ActionFeedbackProvider, null,
      React.createElement(Trigger),
      React.createElement('div', { id: 'root-host' },
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ),
      React.createElement('div', { id: 'modal-a' },
        React.createElement(ActionFeedbackToast, { inModal: true, active: modalA }),
      ),
      React.createElement('div', { id: 'modal-b' },
        React.createElement(ActionFeedbackToast, { inModal: true, active: modalB }),
      ),
    ),
  )

  try {
    await React.act(async () => { renderModals({ modalA: true, modalB: false }) })
    await React.act(async () => { await latestAction.once('memory-add') })

    const rootHost = () => container.querySelector('#root-host')
    const modalAHost = () => container.querySelector('#modal-a')
    const modalBHost = () => container.querySelector('#modal-b')

    assert.equal(container.querySelectorAll('[role="alert"]').length, 1, 'only modal A should render toast')
    assert.ok(modalAHost()?.querySelector('[role="alert"]'))
    assert.equal(rootHost()?.querySelector('[role="alert"]'), null)

    // Open modal B on top of modal A -> only topmost modal B renders toast.
    await React.act(async () => { renderModals({ modalA: true, modalB: true }) })
    assert.equal(container.querySelectorAll('[role="alert"]').length, 1, 'stacked active modals must not render duplicate toasts')
    assert.ok(modalBHost()?.querySelector('[role="alert"]'), 'topmost modal B should host the toast')
    assert.equal(modalAHost()?.querySelector('[role="alert"]'), null, 'lower modal A must yield to topmost modal B')

    // Close modal B -> modal A resumes hosting the toast.
    await React.act(async () => { renderModals({ modalA: true, modalB: false }) })
    assert.equal(container.querySelectorAll('[role="alert"]').length, 1)
    assert.ok(modalAHost()?.querySelector('[role="alert"]'), 'modal A should resume when modal B closes')

    // Close modal A -> root host resumes.
    await React.act(async () => { renderModals({ modalA: false, modalB: false }) })
    assert.equal(container.querySelectorAll('[role="alert"]').length, 1)
    assert.ok(rootHost()?.querySelector('[role="alert"]'), 'root host should resume when all modals close')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('BottomSheet wraps both sheet panel and modal ActionFeedbackToast inside accessibilityViewIsModal', () => {
  const sheetSrc = readFileSync(new URL('./bottom-sheet.tsx', import.meta.url), 'utf8')
  const modalContainerIdx = sheetSrc.indexOf('<View accessibilityViewIsModal style={styles.fill}')
  const animatedPanelIdx = sheetSrc.indexOf('<Animated.View onLayout=')
  const toastIdx = sheetSrc.indexOf('<ActionFeedbackToast inModal')
  assert.ok(modalContainerIdx > 0, 'BottomSheet fill container should carry accessibilityViewIsModal')
  assert.ok(animatedPanelIdx > modalContainerIdx, 'sheet panel should be inside accessibilityViewIsModal container')
  assert.ok(toastIdx > animatedPanelIdx, 'modal ActionFeedbackToast should be inside the same accessibilityViewIsModal container')
  assert.equal(
    sheetSrc.includes('<Animated.View accessibilityViewIsModal'),
    false,
    'Animated.View sheet sibling must not set accessibilityViewIsModal and hide sibling ActionFeedbackToast from VoiceOver',
  )
})

test('Updates.clearDiag invalidates an in-flight pre-clear diagnostics fetch so stale counts do not overwrite post-clear state', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let diagCalls = 0
  let resolveGen1!: (value: unknown) => void
  let resolveGen2!: (value: unknown) => void
  const { ActionFeedbackProvider, ActionFeedbackToast, Updates } = loadMobileUiHarness(async (name) => {
    if (name === 'update-check') return { update: { current: '1.0.0', latest: '1.0.0', available: false, phase: 'idle' }, dsh: null }
    if (name === 'diagnostics') {
      diagCalls += 1
      if (diagCalls === 1) return new Promise((resolve) => { resolveGen1 = resolve })
      return new Promise((resolve) => { resolveGen2 = resolve })
    }
    if (name === 'diagnostics-clear') return { ok: true }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Updates, { navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })

    assert.equal(diagCalls, 1, 'initial diagnostics fetch (gen 1) should be in flight')

    // User triggers Clear diagnostics before gen 1 resolves.
    const clearBtn = [...container.querySelectorAll('button')].find(b => b.textContent.includes('Clear diagnostics'))
    assert.ok(clearBtn, 'Clear diagnostics button should be rendered')
    await React.act(async () => {
      clickBtn(clearBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(diagCalls, 2, 'clearDiag should start a fresh diagnostics fetch (gen 2)')

    // Stale pre-clear gen 1 resolves AFTER diagnostics-clear succeeded -> must be ignored!
    await React.act(async () => {
      resolveGen1({ entries: 42, lastEntry: 'stale pre-clear error' })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(
      container.textContent.includes('42'),
      false,
      'stale pre-clear diagnostics response must not overwrite post-clear state',
    )

    // Fresh post-clear gen 2 resolves -> applied cleanly.
    await React.act(async () => {
      resolveGen2({ entries: 0, lastEntry: null })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent.includes('0') || container.textContent.includes('Empty') || !container.textContent.includes('42'))
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Updates.loadDiagnostics suppresses stale pre-clear rejection after clearDiag succeeds while surfacing newer failures', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let diagCalls = 0
  let rejectGen1!: (err: unknown) => void
  let rejectGen2!: (err: unknown) => void
  let resolveGen3!: (value: unknown) => void
  const { ActionFeedbackProvider, ActionFeedbackToast, Updates } = loadMobileUiHarness(async (name) => {
    if (name === 'update-check') return { update: { current: '1.0.0', latest: '1.0.0', available: false, phase: 'idle' }, dsh: null }
    if (name === 'diagnostics') {
      diagCalls += 1
      if (diagCalls === 1) return new Promise((_, reject) => { rejectGen1 = reject })
      if (diagCalls === 2) return new Promise((_, reject) => { rejectGen2 = reject })
      return new Promise((resolve) => { resolveGen3 = resolve })
    }
    if (name === 'diagnostics-clear') return { ok: true }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Updates, { navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(diagCalls, 1)

    // User triggers Clear diagnostics while gen 1 is still in flight.
    const clearBtn = [...container.querySelectorAll('button')].find(b => b.textContent.includes('Clear diagnostics'))
    assert.ok(clearBtn)
    await React.act(async () => {
      clickBtn(clearBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(diagCalls, 2)

    // Stale pre-clear gen 1 rejects before gen 2 settles -> must be silently suppressed (no error toast).
    await React.act(async () => {
      rejectGen1(new Error('Stale pre-clear diagnostics timeout'))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(
      container.querySelector('[role="alert"]'),
      null,
      'stale pre-clear diagnostics rejection must not surface an error toast',
    )

    // Post-clear gen 2 rejects -> must surface its error toast with Retry.
    await React.act(async () => {
      rejectGen2(new Error('Post-clear diagnostics unavailable'))
      await new Promise(resolve => setImmediate(resolve))
    })
    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'newer post-clear diagnostics failure must surface error toast')
    assert.ok(alert.textContent.includes('Post-clear diagnostics unavailable'))

    // Tapping Retry allocates gen 3 and recovers cleanly.
    const retryBtn = [...alert.querySelectorAll('button')].find(b => b.textContent.includes('Retry'))
    assert.ok(retryBtn, 'Retry button should be available on post-clear failure toast')
    await React.act(async () => {
      clickBtn(retryBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(diagCalls, 3)

    await React.act(async () => {
      resolveGen3({ total: 0, entries: [] })
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(container.querySelector('[role="alert"]'), null, 'successful retry should clear error toast')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('latestOnly suppresses stale onSuccess after a newer failure or newer success', async () => {
  const feedback = createFeedbackStore()
  const ctrl = createAsyncActionController({ ownerId: 'latest-only-test', feedback })

  let resolveA!: (value: string) => void
  let rejectB!: (reason: unknown) => void
  const applied: string[] = []

  const runA = ctrl.execute(
    () => new Promise<string>((resolve) => { resolveA = resolve }),
    { dedupe: false, latestOnly: true },
    (v) => { applied.push(v) },
  )
  const runB = ctrl.execute(
    () => new Promise<string>((_res, reject) => { rejectB = reject }),
    { dedupe: false, latestOnly: true },
    (v) => { applied.push(v) },
  )

  rejectB(new Error('Newer B failed'))
  const resB = await runB
  assert.equal(resB.ok, false)
  assert.equal(ctrl.getState().error, 'Newer B failed')
  assert.equal(feedback.getSnapshot()?.message, 'Newer B failed')

  // Older request A resolves after newer B already failed -> must be skipped without invoking onSuccess.
  resolveA('stale-A')
  const resA = await runA
  assert.deepEqual(resA, { ok: false, skipped: true })
  assert.equal(applied.length, 0, 'stale onSuccess must not run after a newer failure')
  assert.equal(ctrl.getState().error, 'Newer B failed', 'newer failure state must stay intact')
  assert.equal(feedback.getSnapshot()?.message, 'Newer B failed', 'newer failure toast must stay intact')

  // Also verify older request C resolving after newer request D succeeded is skipped.
  let resolveC!: (value: string) => void
  let resolveD!: (value: string) => void
  const runC = ctrl.execute(
    () => new Promise<string>((resolve) => { resolveC = resolve }),
    { dedupe: false, latestOnly: true },
    (v) => { applied.push(v) },
  )
  const runD = ctrl.execute(
    () => new Promise<string>((resolve) => { resolveD = resolve }),
    { dedupe: false, latestOnly: true },
    (v) => { applied.push(v) },
  )

  resolveD('fresh-D')
  assert.deepEqual(await runD, { ok: true, value: 'fresh-D' })
  assert.deepEqual(applied, ['fresh-D'])

  resolveC('stale-C')
  assert.deepEqual(await runC, { ok: false, skipped: true })
  assert.deepEqual(applied, ['fresh-D'], 'stale onSuccess must not run after a newer success')
})

test('Updates background poll success clears stale manual checkAction error toast', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  let pollCallback: (() => void) | null = null
  ;(globalThis as any).setInterval = (fn: () => void) => {
    pollCallback = fn
    return 1 as any
  }
  ;(globalThis as any).clearInterval = () => { pollCallback = null }

  let checkCount = 0
  const { ActionFeedbackProvider, ActionFeedbackToast, Updates } = loadMobileUiHarness(async (name) => {
    if (name === 'diagnostics') return { total: 0, entries: [] }
    if (name === 'update-check') {
      checkCount += 1
      if (checkCount === 1) {
        // Initial load shows installing phase so 2s background poll interval starts.
        return { update: { current: '1.0.0', latest: '1.1.0', phase: 'installing' }, dsh: null }
      }
      if (checkCount === 2) {
        // Manual checkAction fails -> displays persistent error toast owned by checkAction.
        throw new Error('Temporary check error')
      }
      // Background pollAction succeeds with newer state.
      return { update: { current: '1.0.0', latest: '1.1.0', installed: '1.1.0', phase: 'updated' }, dsh: null }
    }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Updates, { navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })

    assert.ok(pollCallback, 'installing state should start background poll interval')

    // Trigger manual check -> fails and shows persistent error toast.
    const checkBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Check for updates'))
    assert.ok(checkBtn, 'Check for updates button should render')
    await React.act(async () => {
      clickBtn(checkBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    const alertBeforePoll = container.querySelector('[role="alert"]')
    assert.ok(alertBeforePoll, 'manual check failure should display error toast')
    assert.match(alertBeforePoll.textContent ?? '', /Temporary check error/)

    // Trigger 2s background poll -> succeeds and must clear stale checkAction toast.
    await React.act(async () => {
      pollCallback?.()
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(container.querySelector('[role="alert"]'), null, 'successful background poll must clear stale manual checkAction toast')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
  }
})

test('ActionFeedbackProvider avoids double TalkBack announcement on Android while announcing on iOS', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  const runCase = async (platform: 'ios' | 'android') => {
    const { ActionFeedbackProvider, ActionFeedbackToast, useActionFeedback, announcements } = loadMobileUiHarness(
      async () => ({ ok: true }),
      undefined,
      { platform },
    )
    let api: ReturnType<typeof useActionFeedback> = null
    function Capture() {
      api = useActionFeedback()
      return null
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await React.act(async () => {
        root.render(React.createElement(ActionFeedbackProvider, null,
          React.createElement(Capture),
          React.createElement(ActionFeedbackToast, { inModal: false }),
        ))
      })
      await React.act(async () => {
        api?.showError('Network down')
      })
      return { announcements: [...announcements] }
    } finally {
      await React.act(async () => { root.unmount() })
      container.remove()
    }
  }

  const androidRes = await runCase('android')
  assert.deepEqual(androidRes.announcements, [], 'Android relies on accessibilityLiveRegion instead of manual announceForAccessibility')

  const iosRes = await runCase('ios')
  assert.deepEqual(iosRes.announcements, ['Network down'], 'iOS uses AccessibilityInfo.announceForAccessibility')
})

test('Sheet mounts an inModal ActionFeedbackToast host so iOS pageSheet errors render inside the sheet and yield to nested modals', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  const { ActionFeedbackProvider, ActionFeedbackToast, RealSheet, useActionFeedback } = loadMobileUiHarness(
    async () => ({ ok: true }),
    undefined,
    { platform: 'ios' },
  )
  let api: ReturnType<typeof useActionFeedback> = null
  function Capture() {
    api = useActionFeedback()
    return null
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    // 1. Sheet open -> root toast yields, Sheet's toast renders the alert inside [data-ui="Sheet"].
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Capture),
        React.createElement('div', { 'data-host': 'sheet-wrap' },
          React.createElement(RealSheet, null, React.createElement('div', null, 'Updates')),
        ),
        React.createElement('div', { 'data-host': 'root-wrap' },
          React.createElement(ActionFeedbackToast, { inModal: false }),
        ),
      ))
    })
    await React.act(async () => {
      api?.showError('Update check failed')
    })
    const sheetWrap = () => container.querySelector('[data-host="sheet-wrap"]')
    const rootWrap = () => container.querySelector('[data-host="root-wrap"]')
    const nestedWrap = () => container.querySelector('[data-host="nested-modal"]')
    assert.ok(sheetWrap()?.querySelector('[role="alert"]'), 'error toast must render inside Sheet on iOS pageSheet')
    assert.equal(rootWrap()?.querySelector('[role="alert"]'), null, 'root toast must yield while Sheet is mounted')

    // 2. Nested RN Modal opens over Sheet -> Sheet yields to the nested Modal host.
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Capture),
        React.createElement('div', { 'data-host': 'sheet-wrap' },
          React.createElement(RealSheet, null, React.createElement('div', null, 'Updates')),
        ),
        React.createElement('div', { 'data-host': 'nested-modal' },
          React.createElement(ActionFeedbackToast, { inModal: true, active: true }),
        ),
        React.createElement('div', { 'data-host': 'root-wrap' },
          React.createElement(ActionFeedbackToast, { inModal: false }),
        ),
      ))
    })
    assert.ok(nestedWrap()?.querySelector('[role="alert"]'), 'nested modal host should take precedence over Sheet')
    assert.equal(sheetWrap()?.querySelector('[role="alert"]'), null, 'Sheet toast should yield to nested modal')

    // 3. Sheet unmounted (or toastActive={false}) -> root toast renders again.
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Capture),
        React.createElement('div', { 'data-host': 'sheet-wrap' },
          React.createElement(RealSheet, { toastActive: false }, React.createElement('div', null, 'Hidden modal sheet')),
        ),
        React.createElement('div', { 'data-host': 'root-wrap' },
          React.createElement(ActionFeedbackToast, { inModal: false }),
        ),
      ))
    })
    assert.ok(rootWrap()?.querySelector('[role="alert"]'), 'root toast must resume when Sheet has toastActive={false}')
    assert.equal(sheetWrap()?.querySelector('[role="alert"]'), null)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Updates clearDiag resets in-flight logAction so stale pre-clear diagnostics log cannot repopulate UI', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let resolveLog!: (v: string) => void
  const { ActionFeedbackProvider, ActionFeedbackToast, Updates } = loadMobileUiHarness(async (name) => {
    if (name === 'update-check') return { update: { current: '1.0.0', latest: '1.0.0' }, dsh: null }
    if (name === 'diagnostics') return { total: 1, entries: [{ text: 'old-err' }] }
    if (name === 'diagnostics-log') return await new Promise<string>((resolve) => { resolveLog = resolve })
    if (name === 'diagnostics-clear') return { ok: true }
    return { ok: true }
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Updates, { navigation: { goBack() {} } }),
        React.createElement(ActionFeedbackToast, { inModal: false }),
      ))
      await new Promise(resolve => setImmediate(resolve))
    })

    // Start slow diagnostics-log request.
    const logBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Diagnostics log'))
    assert.ok(logBtn, 'Diagnostics log button should render')
    await React.act(async () => {
      clickBtn(logBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    // Clear diagnostics while diagnostics-log is still in flight.
    const clearBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Clear diagnostics'))
    assert.ok(clearBtn, 'Clear diagnostics button should render')
    await React.act(async () => {
      clickBtn(clearBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    // Now the stale pre-clear diagnostics-log resolves -> must be ignored.
    await React.act(async () => {
      resolveLog('STALE_LOG_LINE_1\nSTALE_LOG_LINE_2')
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(container.textContent?.includes('STALE_LOG_LINE_1'), false, 'stale pre-clear log must not repopulate after clearDiag')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('Secrets cross-clears save and delete errors so delete failures are not masked and subsequent successes clear stale errors', async () => {
  installMiniDom()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

  let failSave = true
  let failDelete = true
  const { ActionFeedbackProvider, Secrets } = loadMobileUiHarness(
    async (name) => {
      if (name === 'secret-set' && failSave) throw new Error('Invalid name')
      if (name === 'secret-delete' && failDelete) throw new Error('Host is read-only')
      return { ok: true }
    },
    { bots: [], rooms: [], secrets: [{ name: 'EXISTING_KEY', scope: 'all' }] },
  )

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ActionFeedbackProvider, null,
        React.createElement(Secrets, { navigation: { goBack() {} } }),
      ))
    })

    const nameInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'GITHUB_TOKEN')
    const valueInput = [...container.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'Paste or type the key')
    assert.ok(nameInput && valueInput)

    // 1. Save fails -> shows 'Invalid name'.
    await React.act(async () => {
      setInputValue(nameInput, 'BAD KEY')
      setInputValue(valueInput, 'secret-val')
    })
    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')
    assert.ok(saveBtn)
    await React.act(async () => {
      clickBtn(saveBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent?.includes('Invalid name'), 'save error should render')

    // 2. Delete fails without editing inputs -> must replace stale save error with delete error.
    const deleteBtn = [...container.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Delete EXISTING_KEY?')
    assert.ok(deleteBtn)
    await React.act(async () => {
      clickBtn(deleteBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.ok(container.textContent?.includes('Host is read-only'), 'delete error must not be masked by prior save error')
    assert.equal(container.textContent?.includes('Invalid name'), false, 'stale save error should be cleared when delete runs')

    // 3. Subsequent save succeeds -> must clear prior delete error.
    failSave = false
    await React.act(async () => {
      setInputValue(nameInput, 'GOOD_KEY')
      setInputValue(valueInput, 'secret-val-2')
    })
    await React.act(async () => {
      clickBtn(saveBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(container.textContent?.includes('Host is read-only'), false, 'successful save must leave no stale delete error')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})


