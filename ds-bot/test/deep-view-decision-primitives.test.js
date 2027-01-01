import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { DEEP_VIEW_CSS, DeepView, DeepViewActions, hasActiveInlineConfirm } from './src/client/ui/deep-view.js'",
      "export { SHELL_CSS } from './src/client/styles.js'",
      "export { DEEP_VIEW_BLOCKS_CSS, DeepViewOptions, DeepViewStepPager, useStepDrafts } from './src/client/ui/deep-view-blocks.js'",
      "export { useOptionKeys as useCoreOptionKeys } from './src/deep-view/option-keys.js'",
      "export { AppAccessCard } from './src/client/approval-card.js'",
      "export { PendingHandoff } from './src/client/handoff-card.js'",
      "export { PendingQuestion, QuestionCard } from './src/client/questions.js'",
      "export { ESCAPE_PRIORITY, hasEscapeLayer, useEscape } from './src/client/overlay-hooks.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

function loadHarness() {
  let current = null
  let effects = []
  let idSeq = 0
  const docListeners = new Map()
  const winListeners = new Map()

  const depsChanged = (prev, next) => {
    if (!prev || !next || prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }
  const slot = (make) => {
    const idx = current.index++
    return current.slots[idx] ??= make()
  }
  const react = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({
      type,
      props: { ...props, children: children.flat() },
    }),
    useId: () => slot(() => `id-${++idSeq}`),
    useState: (initial) => {
      const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useRef: initial => slot(() => ({ current: initial })),
    useMemo: (make, deps) => {
      const cell = slot(() => ({ deps: null, value: undefined }))
      if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) {
        cell.deps = deps ?? []
        cell.value = make()
      }
      return cell.value
    },
    useCallback: (fn, deps) => react.useMemo(() => fn, deps),
    useEffect: (fn, deps) => {
      const cell = slot(() => ({ deps: null, cleanup: null }))
      if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) {
        cell.deps = deps ?? []
        effects.push(() => {
          cell.cleanup?.()
          const clean = fn()
          cell.cleanup = typeof clean === 'function' ? clean : null
        })
      }
    },
    useLayoutEffect: (fn, deps) => react.useEffect(fn, deps),
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
  }

  const add = (map, type, fn, capture) => {
    const key = `${type}:${Boolean(capture)}`
    if (!map.has(key)) map.set(key, new Set())
    map.get(key).add(fn)
  }
  const remove = (map, type, fn, capture) => {
    map.get(`${type}:${Boolean(capture)}`)?.delete(fn)
  }
  const dispatchKey = (key, extra = {}) => {
    let defaultPrevented = false
    let stopped = false
    const event = {
      key,
      target: { tagName: 'BODY' },
      defaultPrevented: false,
      preventDefault() { defaultPrevented = true; this.defaultPrevented = true },
      stopPropagation() { stopped = true },
      ...extra,
    }
    const docList = Array.from(docListeners.get('keydown:true') ?? [])
    for (const fn of docList) {
      fn(event)
      if (stopped) return { defaultPrevented, stopped }
    }
    const winList = Array.from(winListeners.get('keydown:false') ?? [])
    for (const fn of winList) {
      fn(event)
      if (stopped) return { defaultPrevented, stopped }
    }
    return { defaultPrevented, stopped }
  }

  const activeModals = []
  const activeDialogs = []
  const activeMenus = []
  const activeListboxes = []
  let inlineConfirmDomNode = null
  const document = {
    activeElement: { tagName: 'BODY' },
    querySelector: (selector) => {
      if (selector.includes('[data-inline-confirm]') && inlineConfirmDomNode) return inlineConfirmDomNode
      return null
    },
    querySelectorAll: (selector) => {
      const results = []
      if (selector.includes('aria-modal') || selector.includes('alertdialog')) results.push(...activeModals)
      if (selector.includes('role="dialog"')) results.push(...activeDialogs)
      if (selector.includes('role="menu"')) results.push(...activeMenus)
      if (selector.includes('role="listbox"')) results.push(...activeListboxes)
      return results
    },
    addEventListener: (type, fn, capture) => add(docListeners, type, fn, capture),
    removeEventListener: (type, fn, capture) => remove(docListeners, type, fn, capture),
  }
  const window = {
    addEventListener: (type, fn, capture) => add(winListeners, type, fn, capture),
    removeEventListener: (type, fn, capture) => remove(winListeners, type, fn, capture),
  }

  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: name => (name === 'react' ? react : {}),
    document,
    window,
    URL,
    setTimeout,
    clearTimeout,
  }, { filename: 'decision-primitives.cjs' })

  const focusedLog = []
  const mount = (Component, initialProps) => {
    const states = new Map()
    let props = initialProps
    const flush = () => {
      const batch = effects
      effects = []
      for (const eff of batch) eff()
    }
    const expand = (node, path) => {
      if (node === null || node === undefined || typeof node === 'boolean') return null
      if (Array.isArray(node)) return node.map((item, idx) => expand(item, `${path}.${idx}`))
      if (typeof node !== 'object') return node
      if (typeof node.type === 'function') {
        const key = `${path}:${node.type.name || 'fn'}`
        const st = states.get(key) ?? { slots: [] }
        states.set(key, st)
        const prev = current
        current = { slots: st.slots, index: 0 }
        try {
          return expand(node.type(node.props), `${key}:fn`)
        } finally {
          current = prev
        }
      }
      const rendered = { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}:c`) } }
      const ref = rendered.props?.ref
      if (ref) {
        const label = textOf(rendered)
        const handle = {
          tagName: String(rendered.type).toUpperCase(),
          label,
          focus() { focusedLog.push(label) },
        }
        if (typeof ref === 'function') ref(handle)
        else if (typeof ref === 'object') ref.current = handle
      }
      return rendered
    }
    return {
      render(nextProps = props) {
        props = nextProps
        const tree = expand(react.createElement(Component, props), 'root')
        flush()
        return tree
      },
      unmount() {
        for (const st of states.values()) {
          for (const s of st.slots) s?.cleanup?.()
        }
        states.clear()
      },
    }
  }

  return {
    ...mod.exports,
    mount,
    dispatchKey,
    react,
    document,
    focusedLog,
    activeModals,
    activeDialogs,
    activeMenus,
    activeListboxes,
    setInlineConfirmDomNode: (node) => { inlineConfirmDomNode = node },
  }
}

const all = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => all(child, match))
  if (!node || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...all(node.props?.children, match)]
}
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

test('AppAccessCard Escape cancellation restores default buttons without closing parent drawer', () => {
  const h = loadHarness()
  let drawerClosed = 0
  const answered = []

  function Host({ ask }) {
    h.useEscape(() => { drawerClosed += 1 }, true, { priority: h.ESCAPE_PRIORITY.DRAWER })
    return h.react.createElement(h.AppAccessCard, {
      ask,
      botName: 'Nova',
      actions: { computerAppAnswer: async (id, choice) => { answered.push([id, choice]) } },
    })
  }

  const inst = h.mount(Host, { ask: { id: 'ask-1', appName: 'Finder' } })
  const tree1 = inst.render()
  const btns1 = all(tree1, n => n.type === 'button')
  assert.deepEqual(btns1.map(textOf), ['Reject', 'Allow once', 'Always allow', 'Full access'])
  assert.match(btns1[1].props.className, /\bbt-q-submit\b/)

  // Click Full access -> inline confirmation bar appears, computerAppAnswer is NOT called.
  btns1[3].props.onClick()
  const tree2 = inst.render()
  assert.deepEqual(answered, [])
  assert.equal(h.hasActiveInlineConfirm(), true)
  const confirmBar = all(tree2, n => n.props?.['data-inline-confirm'] !== undefined)
  assert.equal(confirmBar.length, 1)
  assert.ok(textOf(confirmBar[0]).includes('Allow Nova to use all apps without asking?'))
  assert.deepEqual(all(tree2, n => n.type === 'button').map(textOf), ['Cancel', 'Confirm full access'])

  // Pressing Escape cancels inline confirmation ONLY — parent drawer stays open.
  const esc = h.dispatchKey('Escape')
  assert.equal(esc.defaultPrevented, true)
  assert.equal(drawerClosed, 0)
  const tree3 = inst.render()
  assert.equal(h.hasActiveInlineConfirm(), false)
  assert.deepEqual(all(tree3, n => n.type === 'button').map(textOf), ['Reject', 'Allow once', 'Always allow', 'Full access'])
  assert.deepEqual(answered, [])

  // Next Escape closes the parent drawer now that inline confirmation is gone.
  h.dispatchKey('Escape')
  assert.equal(drawerClosed, 1)
  inst.unmount()
})

test('option letter shortcuts A/B/C are disabled while an inline confirmation bar is active', () => {
  const h = loadHarness()
  const picked = []

  function Combo() {
    return h.react.createElement('div', null,
      h.react.createElement(h.DeepViewOptions, {
        options: [{ label: 'Alpha' }, { label: 'Beta' }],
        onPick: value => picked.push(value),
      }),
      h.react.createElement(h.DeepViewActions, {
        actions: [{
          key: 'danger',
          label: 'Full access',
          variant: 'danger',
          confirm: { prompt: 'Grant full access?', confirmLabel: 'Confirm full access' },
          onClick: () => {},
        }],
      }))
  }

  const inst = h.mount(Combo, {})
  const tree1 = inst.render()
  // Before confirmation: pressing 'a' selects Alpha.
  h.dispatchKey('a')
  assert.deepEqual(picked, ['Alpha'])

  // Activate inline confirmation bar.
  const fullBtn = all(tree1, n => n.type === 'button' && textOf(n) === 'Full access')[0]
  fullBtn.props.onClick()
  inst.render()
  assert.equal(h.hasActiveInlineConfirm(), true)

  // While confirming: pressing 'b' is ignored.
  h.dispatchKey('b')
  assert.deepEqual(picked, ['Alpha'])

  // Cancel confirmation with Escape -> letter shortcut works again.
  h.dispatchKey('Escape')
  inst.render()
  assert.equal(h.hasActiveInlineConfirm(), false)
  h.dispatchKey('b')
  assert.deepEqual(picked, ['Alpha', 'Beta'])
  inst.unmount()
})

test('QuestionCard displays step pager, preserves drafts when stepping back, and submits only on final confirmation', () => {
  const h = loadHarness()
  const submitted = []
  const pending = {
    key: 'q-multi-1',
    kind: 'question',
    sessionId: 'bot-1',
    questions: [
      { id: 'q1', header: 'Target', question: 'Which environment?', options: ['Staging', 'Production'] },
      { id: 'q2', header: 'Notes', question: 'Any rollout notes?', options: ['Standard', 'Canary'] },
      { id: 'q3', header: 'Confirm', question: 'Notify channel?', options: ['Yes', 'No'] },
    ],
    answer: async (payload) => { submitted.push(payload) },
    dismiss: async () => {},
  }

  const inst = h.mount(h.QuestionCard, { sessionId: 'bot-1', matched: pending, actions: {} })
  let tree = inst.render()

  // Header shows Question 1 of 3 with Previous disabled and Next enabled.
  assert.ok(textOf(tree).includes('Question 1 of 3'))
  const prevBtn = () => all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Go to previous question')[0]
  const nextBtn = () => all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Go to next question')[0]
  assert.equal(prevBtn().props.disabled, true)
  assert.equal(nextBtn().props.disabled, false)

  // Select Staging on Q1 -> advances to Q2 without submitting.
  all(tree, n => n.type === 'button' && n.props?.className === 'bt-q-opt' && textOf(n).includes('Staging'))[0].props.onClick()
  tree = inst.render()
  assert.deepEqual(submitted, [])
  assert.ok(textOf(tree).includes('Question 2 of 3'))
  assert.equal(prevBtn().props.disabled, false)

  // Type custom text on Q2, then step back to Q1 and change Staging -> Production.
  all(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'Deploy after QA' } })
  tree = inst.render()
  prevBtn().props.onClick()
  tree = inst.render()
  assert.ok(textOf(tree).includes('Question 1 of 3'))
  const stagingBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-q-opt' && textOf(n).includes('Staging'))[0]
  assert.equal(stagingBtn.props['aria-pressed'], true)

  // Change Q1 to Production -> advances to Q2 (or Q3 since Q2 is already answered!).
  all(tree, n => n.type === 'button' && n.props?.className === 'bt-q-opt' && textOf(n).includes('Production'))[0].props.onClick()
  tree = inst.render()
  assert.ok(textOf(tree).includes('Question 3 of 3'))
  assert.deepEqual(submitted, [])

  // Step back to Q2 and verify custom text is preserved.
  prevBtn().props.onClick()
  tree = inst.render()
  assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, 'Deploy after QA')

  // Step forward to Q3 and pick Yes -> does NOT auto-submit on final step!
  nextBtn().props.onClick()
  tree = inst.render()
  assert.ok(textOf(tree).includes('Question 3 of 3'))
  all(tree, n => n.type === 'button' && n.props?.className === 'bt-q-opt' && textOf(n).includes('Yes'))[0].props.onClick()
  tree = inst.render()
  assert.deepEqual(submitted, [], 'selecting an option on the final step must not auto-submit')

  // Explicit Submit submits all edited answers.
  const form = all(tree, n => n.type === 'form')[0]
  form.props.onSubmit({ preventDefault() {} })
  assert.deepEqual(JSON.parse(JSON.stringify(submitted)), [{
    answers: [
      { id: 'q1', selected: ['Production'] },
      { id: 'q2', selected: [], custom: 'Deploy after QA' },
      { id: 'q3', selected: ['Yes'] },
    ],
  }])
  inst.unmount()
})

test('PendingQuestion (ask_user) stays compact without a Question 1 of 1 pager', () => {
  const h = loadHarness()
  const inst = h.mount(h.PendingQuestion, {
    sessionId: 'bot-1',
    question: { id: 'u1', question: 'Proceed?', options: ['Yes', 'No'] },
    actions: { answerQuestion: async () => {}, dismissQuestion: async () => {} },
    inline: true,
  })
  const tree = inst.render()
  assert.equal(textOf(tree).includes('Question 1 of 1'), false)
  assert.equal(all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Go to previous question').length, 0)
  inst.unmount()
})

test('DeepViewActions moves focus to Cancel on confirm activation and restores focus to trigger on cancel', () => {
  const h = loadHarness()
  const inst = h.mount(h.AppAccessCard, {
    ask: { id: 'ask-focus', appName: 'Finder' },
    botName: 'Nova',
    actions: { computerAppAnswer: async () => {} },
  })
  const tree1 = inst.render()
  const fullBtn = all(tree1, n => n.type === 'button' && textOf(n) === 'Full access')[0]
  assert.deepEqual(h.focusedLog, [])

  // Activate inline confirm -> focus moves to safe default (Cancel).
  fullBtn.props.onClick()
  const tree2 = inst.render()
  assert.deepEqual(h.focusedLog, ['Cancel'])

  // Cancel via button -> focus returns to Full access trigger.
  const cancelBtn = all(tree2, n => n.type === 'button' && textOf(n) === 'Cancel')[0]
  cancelBtn.props.onClick()
  inst.render()
  assert.deepEqual(h.focusedLog, ['Cancel', 'Full access'])

  // Re-activate and cancel via Escape -> focus moves to Cancel, then returns to Full access.
  const tree3 = inst.render()
  all(tree3, n => n.type === 'button' && textOf(n) === 'Full access')[0].props.onClick()
  inst.render()
  h.dispatchKey('Escape')
  inst.render()
  assert.deepEqual(h.focusedLog, ['Cancel', 'Full access', 'Cancel', 'Full access'])
  inst.unmount()
})

test('hiding a DeepView card clears active inlineConfirmStore so option shortcuts never lock up', () => {
  const h = loadHarness()
  const picked = []

  function Combo({ hidden }) {
    return h.react.createElement('div', null,
      h.react.createElement(h.DeepViewOptions, {
        options: [{ label: 'Alpha' }, { label: 'Beta' }],
        onPick: value => picked.push(value),
      }),
      h.react.createElement(h.DeepView, {
        title: 'Access',
        hidden,
        buttons: [{
          key: 'full',
          label: 'Full access',
          variant: 'danger',
          confirm: { prompt: 'Grant full access?', confirmLabel: 'Confirm full access' },
          onClick: () => {},
        }],
      }))
  }

  const inst = h.mount(Combo, { hidden: false })
  const tree1 = inst.render({ hidden: false })
  all(tree1, n => n.type === 'button' && textOf(n) === 'Full access')[0].props.onClick()
  inst.render({ hidden: false })
  assert.equal(h.hasActiveInlineConfirm(), true)

  // Option shortcut is blocked while confirm bar is visible.
  h.dispatchKey('a')
  assert.deepEqual(picked, [])

  // Hiding the card releases inlineConfirmStore immediately even while mounted.
  inst.render({ hidden: true })
  assert.equal(h.hasActiveInlineConfirm(), false)
  h.dispatchKey('a')
  assert.deepEqual(picked, ['Alpha'])

  // Unhiding renders the default button row rather than a stale confirm bar.
  const treeAfter = inst.render({ hidden: false })
  assert.equal(h.hasActiveInlineConfirm(), false)
  assert.deepEqual(all(treeAfter, n => n.type === 'button' && textOf(n) === 'Full access').length, 1)
  inst.unmount()
})

test('solid danger confirm button uses dedicated --bt-danger-ink token with >= 4.5:1 WCAG AA contrast', () => {
  const h = loadHarness()
  assert.match(h.DEEP_VIEW_CSS, /\.bt-q-submit\.bt-card-btn-danger-solid\{background:var\(--bt-danger\);color:var\(--bt-danger-ink\)\}/)
  assert.doesNotMatch(h.DEEP_VIEW_CSS, /\.bt-q-submit\.bt-card-btn-danger-solid\{[^}]*--bt-accent-ink/)

  const lightBlock = /body\{([^}]+)\}/.exec(h.SHELL_CSS)?.[1] || ''
  const darkBlock = /body\[data-ds-dark-theme\]\{([^}]+)\}/.exec(h.SHELL_CSS)?.[1] || ''
  const lightDanger = /--bt-danger:(#[0-9a-f]{6})/i.exec(lightBlock)?.[1]
  const lightDangerInk = /--bt-danger-ink:(#[0-9a-f]{6})/i.exec(lightBlock)?.[1]
  const darkDanger = /--bt-danger:(#[0-9a-f]{6})/i.exec(darkBlock)?.[1]
  const darkDangerInk = /--bt-danger-ink:(#[0-9a-f]{6})/i.exec(darkBlock)?.[1]
  assert.ok(lightDanger && lightDangerInk, 'light theme must define --bt-danger and --bt-danger-ink')
  assert.ok(darkDanger && darkDangerInk, 'dark theme must define --bt-danger and --bt-danger-ink')

  const relLum = (hex) => {
    const ch = [1, 3, 5].map((i) => {
      const s = parseInt(hex.slice(i, i + 2), 16) / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
  }
  const contrast = (a, b) => {
    const [hi, lo] = [relLum(a), relLum(b)].sort((x, y) => y - x)
    return (hi + 0.05) / (lo + 0.05)
  }
  assert.ok(contrast(lightDanger, lightDangerInk) >= 4.5, 'light --bt-danger-ink on --bt-danger must meet WCAG AA')
  assert.ok(contrast(darkDanger, darkDangerInk) >= 4.5, 'dark --bt-danger-ink on --bt-danger must meet WCAG AA')
})

test('useStepDrafts calls loadInitial only once on mount and once per resetKey change', () => {
  const h = loadHarness()
  let loads = 0
  const stepsA = [{ id: 'a1' }, { id: 'a2' }]
  const stepsB = [{ id: 'b1' }, { id: 'b2' }]
  const loadInitial = (key, steps) => {
    loads += 1
    return { index: 0, drafts: steps.map(s => ({ id: s.id, selected: [], custom: '', skipped: false })), visited: [0], minimized: key === 'k2' }
  }
  function Harness({ resetKey, steps }) {
    const stepper = h.useStepDrafts(steps, { resetKey, loadInitial })
    return h.react.createElement('div', { 'data-key': stepper.stateKey, 'data-min': String(Boolean(stepper.initial?.minimized)) })
  }
  const inst = h.mount(Harness, { resetKey: 'k1', steps: stepsA })
  inst.render({ resetKey: 'k1', steps: stepsA })
  assert.equal(loads, 1)
  inst.render({ resetKey: 'k1', steps: stepsA })
  assert.equal(loads, 1)
  inst.render({ resetKey: 'k2', steps: stepsB })
  assert.equal(loads, 2)
  inst.render({ resetKey: 'k2', steps: stepsB })
  assert.equal(loads, 2)
  inst.unmount()
})

test('QuestionCard multi-question Skip on final step submits when all earlier steps are ready', () => {
  const h = loadHarness()
  const submitted = []
  const pending = {
    key: 'q-skip-last',
    kind: 'question',
    sessionId: 'bot-1',
    questions: [
      { id: 'q1', question: 'Step 1?', options: ['A', 'B'] },
      { id: 'q2', question: 'Step 2?', options: ['C', 'D'] },
    ],
    answer: async (payload) => { submitted.push(payload) },
    dismiss: async () => {},
  }
  const inst = h.mount(h.QuestionCard, { sessionId: 'bot-1', matched: pending, actions: {} })
  let tree = inst.render()
  // Answer Q1 -> advances to Q2.
  all(tree, n => n.type === 'button' && n.props?.className === 'bt-q-opt' && textOf(n).includes('A'))[0].props.onClick()
  tree = inst.render()
  assert.ok(textOf(tree).includes('Question 2 of 2'))
  // Skip Q2 -> submits batch with Q1 answered and Q2 skipped (matching ClassicQuestionCard).
  all(tree, n => n.type === 'button' && textOf(n) === 'Skip')[0].props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(submitted)), [{
    answers: [
      { id: 'q1', selected: ['A'] },
      { id: 'q2', selected: [] },
    ],
  }])
  inst.unmount()
})

test('QuestionCard multi-question Enter on empty custom input does not bypass disabled Next question', () => {
  const h = loadHarness()
  const pending = {
    key: 'q-empty-enter',
    kind: 'question',
    sessionId: 'bot-1',
    questions: [
      { id: 'q1', question: 'Step 1?', options: ['A', 'B'] },
      { id: 'q2', question: 'Step 2?', options: ['C', 'D'] },
    ],
    answer: async () => {},
    dismiss: async () => {},
  }
  const inst = h.mount(h.QuestionCard, { sessionId: 'bot-1', matched: pending, actions: {} })
  let tree = inst.render()
  assert.ok(textOf(tree).includes('Question 1 of 2'))
  const nextBtn = all(tree, n => n.type === 'button' && textOf(n) === 'Next question')[0]
  assert.equal(nextBtn.props.disabled, true)

  // Press Enter in empty custom textarea -> stays on Question 1 of 2.
  const textarea = all(tree, n => n.type === 'textarea')[0]
  let prevented = false
  textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  tree = inst.render()
  assert.ok(textOf(tree).includes('Question 1 of 2'))

  // Type a custom answer and press Enter -> advances to Question 2 of 2.
  all(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'Custom answer' } })
  tree = inst.render()
  all(tree, n => n.type === 'textarea')[0].props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
  tree = inst.render()
  assert.ok(textOf(tree).includes('Question 2 of 2'))
  inst.unmount()
})

test('background DeepViewActions inline confirm yields Escape to foreground palette/modal', () => {
  const h = loadHarness()
  let paletteClosed = 0
  const fakePalette = { contains: () => false, closest: () => null }

  function Host({ paletteOpen }) {
    h.useEscape(() => { paletteClosed += 1 }, paletteOpen, { priority: h.ESCAPE_PRIORITY.PALETTE })
    return h.react.createElement(h.DeepViewActions, {
      actions: [{
        key: 'full',
        label: 'Full access',
        variant: 'danger',
        confirm: { prompt: 'Grant full access?', confirmLabel: 'Confirm full access' },
        onClick: () => {},
      }],
    })
  }

  const inst = h.mount(Host, { paletteOpen: false })
  const tree1 = inst.render({ paletteOpen: false })
  all(tree1, n => n.type === 'button' && textOf(n) === 'Full access')[0].props.onClick()
  inst.render({ paletteOpen: false })
  assert.equal(h.hasActiveInlineConfirm(), true)

  // Open foreground command palette (aria-modal="true" not containing the confirm bar).
  h.activeModals.push(fakePalette)
  inst.render({ paletteOpen: true })

  // Pressing Escape closes the foreground palette; background inline confirm stays open.
  const esc1 = h.dispatchKey('Escape')
  assert.equal(esc1.defaultPrevented, true)
  assert.equal(paletteClosed, 1)
  assert.equal(h.hasActiveInlineConfirm(), true)

  // Once the foreground palette closes, the next Escape cancels the inline confirm bar.
  h.activeModals.length = 0
  inst.render({ paletteOpen: false })
  const esc2 = h.dispatchKey('Escape')
  assert.equal(esc2.defaultPrevented, true)
  inst.render({ paletteOpen: false })
  assert.equal(h.hasActiveInlineConfirm(), false)
  inst.unmount()
})

test('inline confirm cancels on Escape over non-modal role="dialog" when focused, and yields when focus moves into the dialog', () => {
  const h = loadHarness()
  let sheetClosed = 0
  const sheetBtn = { tagName: 'BUTTON' }
  const fakeSheetDialog = { contains: node => node === sheetBtn, closest: () => null }
  const cancelBtn = { tagName: 'BUTTON' }
  const confirmBarEl = {
    isConnected: true,
    contains: node => node === cancelBtn,
    closest: () => null,
  }

  function Host({ sheetOpen }) {
    h.useEscape(() => { sheetClosed += 1 }, sheetOpen, { priority: h.ESCAPE_PRIORITY.DIALOG })
    return h.react.createElement(h.DeepViewActions, {
      actions: [{
        key: 'full',
        label: 'Full access',
        variant: 'danger',
        confirm: { prompt: 'Grant full access?', confirmLabel: 'Confirm full access' },
        onClick: () => {},
      }],
    })
  }

  const inst = h.mount(Host, { sheetOpen: true })
  const tree1 = inst.render({ sheetOpen: true })
  all(tree1, n => n.type === 'button' && textOf(n) === 'Full access')[0].props.onClick()
  const tree2 = inst.render({ sheetOpen: true })
  assert.equal(h.hasActiveInlineConfirm(), true)
  const barNode = all(tree2, n => n.props && 'data-inline-confirm' in n.props)[0]
  assert.equal(barNode.props.tabIndex, -1)
  barNode.props.ref.current = confirmBarEl

  // Non-modal role="dialog" (e.g. ExchangeDialog sheet) is mounted.
  h.activeDialogs.push(fakeSheetDialog)

  // When focus is inside the non-modal dialog, Escape closes the dialog instead of the confirm bar.
  h.document.activeElement = sheetBtn
  const esc1 = h.dispatchKey('Escape')
  assert.equal(esc1.defaultPrevented, true)
  assert.equal(sheetClosed, 1)
  assert.equal(h.hasActiveInlineConfirm(), true)

  // When focus is on the inline confirm bar's Cancel button while a non-modal dialog is open,
  // Escape cancels the inline confirm bar instead of closing the background non-modal dialog.
  h.document.activeElement = cancelBtn
  const esc2 = h.dispatchKey('Escape')
  assert.equal(esc2.defaultPrevented, true)
  inst.render({ sheetOpen: true })
  assert.equal(h.hasActiveInlineConfirm(), false)
  assert.equal(sheetClosed, 1)
  h.activeDialogs.length = 0
  inst.unmount()
})

test('QuestionCard respects enterToSend=false and supports Cmd/Ctrl+Enter', () => {
  const h = loadHarness()
  const submitted = []
  const pending = {
    key: 'q-enter-pref',
    kind: 'question',
    sessionId: 'bot-1',
    questions: [
      { id: 'q1', question: 'Step 1?', options: ['A', 'B'] },
      { id: 'q2', question: 'Step 2?', options: ['C', 'D'] },
    ],
    answer: async (payload) => { submitted.push(payload) },
    dismiss: async () => {},
  }
  const inst = h.mount(h.QuestionCard, { sessionId: 'bot-1', matched: pending, actions: {}, enterToSend: false })
  let tree = inst.render()
  all(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'Draft 1' } })
  tree = inst.render()

  // Plain Enter must not preventDefault or advance when enterToSend is false.
  let plainPrevented = false
  all(tree, n => n.type === 'textarea')[0].props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() { plainPrevented = true } })
  assert.equal(plainPrevented, false)
  tree = inst.render()
  assert.ok(textOf(tree).includes('Question 1 of 2'))

  // Cmd/Ctrl+Enter advances even when enterToSend is false.
  let modPrevented = false
  all(tree, n => n.type === 'textarea')[0].props.onKeyDown({ key: 'Enter', metaKey: true, shiftKey: false, preventDefault() { modPrevented = true } })
  assert.equal(modPrevented, true)
  tree = inst.render()
  assert.ok(textOf(tree).includes('Question 2 of 2'))

  // Empty Enter on final step does not jump back to Q1.
  all(tree, n => n.type === 'textarea')[0].props.onKeyDown({ key: 'Enter', ctrlKey: true, shiftKey: false, preventDefault() {} })
  tree = inst.render()
  assert.ok(textOf(tree).includes('Question 2 of 2'))
  assert.deepEqual(submitted, [])
  inst.unmount()
})

test('hasEscapeLayer skips layers whose when predicate returns false', () => {
  const h = loadHarness()
  let eligible = false
  function Host() {
    h.useEscape(() => {}, true, { priority: h.ESCAPE_PRIORITY.INLINE_ACTION, when: () => eligible })
    return null
  }
  const inst = h.mount(Host, {})
  inst.render()
  assert.equal(h.hasEscapeLayer(), false)
  eligible = true
  assert.equal(h.hasEscapeLayer(), true)
  eligible = false
  assert.equal(h.hasEscapeLayer(), false)
  inst.unmount()
})

test('DEEP_VIEW_BLOCKS_CSS disables transitions on .bt-q-nav-btn for reduced motion and effects-off', () => {
  const h = loadHarness()
  assert.match(h.DEEP_VIEW_BLOCKS_CSS, /body\[data-bt-effects=off\]\s+\.bt-q-nav-btn\{transition:none\}/)
  assert.match(h.DEEP_VIEW_BLOCKS_CSS, /@media \(prefers-reduced-motion:reduce\)\{\.bt-q-nav-btn\{transition:none\}\}/)
})

test('blueprint option-keys ignores letter shortcuts while [data-inline-confirm] is mounted', () => {
  const h = loadHarness()
  const picked = []

  function BlueprintOptions() {
    h.useCoreOptionKeys(2, idx => picked.push(idx), null)
    return null
  }

  const inst = h.mount(BlueprintOptions, {})
  inst.render()

  h.dispatchKey('a')
  assert.deepEqual(picked, [0])

  // While an inline confirmation bar is mounted, blueprint letter shortcuts must not fire.
  h.setInlineConfirmDomNode({ tagName: 'DIV' })
  const blocked = h.dispatchKey('b')
  assert.equal(blocked.defaultPrevented, false)
  assert.deepEqual(picked, [0])

  // Once the inline confirmation bar unmounts, letter shortcuts resume.
  h.setInlineConfirmDomNode(null)
  const resumed = h.dispatchKey('b')
  assert.equal(resumed.defaultPrevented, true)
  assert.deepEqual(picked, [0, 1])
  inst.unmount()
})

test('inline confirm ignores [data-leaving] modals on Escape so exiting animations do not block cancellation', () => {
  const h = loadHarness()
  const leavingModal = {
    contains: () => false,
    closest: selector => (selector === '[data-leaving]' ? {} : null),
  }

  function Host() {
    return h.react.createElement(h.DeepViewActions, {
      actions: [{
        key: 'full',
        label: 'Full access',
        variant: 'danger',
        confirm: { prompt: 'Grant full access?', confirmLabel: 'Confirm full access' },
        onClick: () => {},
      }],
    })
  }

  const inst = h.mount(Host, {})
  const tree = inst.render()
  all(tree, n => n.type === 'button' && textOf(n) === 'Full access')[0].props.onClick()
  inst.render()
  assert.equal(h.hasActiveInlineConfirm(), true)

  // A modal already in its exit animation ([data-leaving]) must not block Escape cancellation.
  h.activeModals.push(leavingModal)
  const esc = h.dispatchKey('Escape')
  assert.equal(esc.defaultPrevented, true)
  inst.render()
  assert.equal(h.hasActiveInlineConfirm(), false)
  h.activeModals.length = 0
  inst.unmount()
})

test('background inline confirm yields Escape to foreground menus, listboxes, and editable inputs', () => {
  const h = loadHarness()
  const fakeListbox = { contains: () => false, closest: () => null }
  const fakeMenu = { contains: () => false, closest: () => null }

  function Host() {
    return h.react.createElement(h.DeepViewActions, {
      actions: [{
        key: 'full',
        label: 'Full access',
        variant: 'danger',
        confirm: { prompt: 'Grant full access?', confirmLabel: 'Confirm full access' },
        onClick: () => {},
      }],
    })
  }

  const inst = h.mount(Host, {})
  const tree = inst.render()
  all(tree, n => n.type === 'button' && textOf(n) === 'Full access')[0].props.onClick()
  inst.render()
  assert.equal(h.hasActiveInlineConfirm(), true)

  // Composer textarea focused + slash menu (role="listbox") open -> Escape must not cancel confirm bar.
  h.document.activeElement = { tagName: 'TEXTAREA' }
  h.activeListboxes.push(fakeListbox)
  assert.equal(h.dispatchKey('Escape').defaultPrevented, false)
  assert.equal(h.hasActiveInlineConfirm(), true)

  // Chart menu (role="menu") open with non-editable focus -> Escape must not cancel confirm bar.
  h.activeListboxes.length = 0
  h.document.activeElement = { tagName: 'BODY' }
  h.activeMenus.push(fakeMenu)
  assert.equal(h.dispatchKey('Escape').defaultPrevented, false)
  assert.equal(h.hasActiveInlineConfirm(), true)

  // Sidebar rename input focused -> Escape must not cancel confirm bar.
  h.activeMenus.length = 0
  h.document.activeElement = { tagName: 'INPUT' }
  assert.equal(h.dispatchKey('Escape').defaultPrevented, false)
  assert.equal(h.hasActiveInlineConfirm(), true)

  // Focus back on non-editable element with no foreground overlays -> Escape cancels confirm bar.
  h.document.activeElement = { tagName: 'BODY' }
  assert.equal(h.dispatchKey('Escape').defaultPrevented, true)
  inst.render()
  assert.equal(h.hasActiveInlineConfirm(), false)
  inst.unmount()
})

test('DeepViewActions preserves type="submit" and triggers form.requestSubmit on confirm', () => {
  const h = loadHarness()
  let formSubmitted = 0
  let clicked = 0

  function Host() {
    return h.react.createElement(h.DeepViewActions, {
      actions: [{
        key: 'save',
        type: 'submit',
        label: 'Delete & Save',
        variant: 'danger',
        confirm: { prompt: 'Submit form?', confirmLabel: 'Confirm submit' },
        onClick: () => { clicked += 1 },
      }],
    })
  }

  const inst = h.mount(Host, {})
  const tree1 = inst.render()
  const triggerBtn = all(tree1, n => n.type === 'button' && textOf(n) === 'Delete & Save')[0]
  assert.equal(triggerBtn.props.type, 'button')
  let triggerPrevented = false
  triggerBtn.props.onClick({
    preventDefault() { triggerPrevented = true },
  })
  assert.equal(triggerPrevented, true)
  assert.equal(formSubmitted, 0)

  const tree2 = inst.render()
  const confirmBtn = all(tree2, n => n.type === 'button' && textOf(n) === 'Confirm submit')[0]
  assert.equal(confirmBtn.props.type, 'submit')

  let confirmPrevented = false
  confirmBtn.props.onClick({
    defaultPrevented: false,
    preventDefault() { confirmPrevented = true; this.defaultPrevented = true },
    currentTarget: { form: { requestSubmit() { formSubmitted += 1 } } },
  })
  assert.equal(clicked, 1)
  assert.equal(confirmPrevented, true)
  assert.equal(formSubmitted, 1)
  inst.unmount()
})

test('DeepViewActions ignores truthy non-object confirm values instead of turning button into a no-op', () => {
  const h = loadHarness()
  let clicked = 0

  function Host() {
    return h.react.createElement(h.DeepViewActions, {
      actions: [{
        key: 'go',
        label: 'Proceed',
        confirm: true,
        onClick: () => { clicked += 1 },
      }],
    })
  }

  const inst = h.mount(Host, {})
  const tree = inst.render()
  all(tree, n => n.type === 'button' && textOf(n) === 'Proceed')[0].props.onClick()
  assert.equal(clicked, 1)
  assert.equal(h.hasActiveInlineConfirm(), false)
  inst.unmount()
})

test('focused inline confirm bar wins Escape over later-registered INLINE_ACTION layers but yields when unfocused or under MENU', () => {
  const h = loadHarness()
  let browserPickedOpen = false
  let browserClosed = 0
  let menuOpen = false
  let menuClosed = 0

  function Host() {
    h.useEscape(() => { browserClosed += 1; browserPickedOpen = false }, browserPickedOpen, { priority: h.ESCAPE_PRIORITY.INLINE_ACTION })
    h.useEscape(() => { menuClosed += 1; menuOpen = false }, menuOpen, { priority: h.ESCAPE_PRIORITY.MENU })
    return h.react.createElement(h.DeepViewActions, {
      actions: [{
        key: 'full',
        label: 'Full access',
        variant: 'danger',
        confirm: { prompt: 'Grant full access?', confirmLabel: 'Confirm full access' },
        onClick: () => {},
      }],
    })
  }

  const inst = h.mount(Host, {})
  let tree = inst.render()
  // 1. Open inline confirm bar first (registers INLINE_CONFIRM before browser-pane INLINE_ACTION).
  all(tree, n => n.type === 'button' && textOf(n) === 'Full access')[0].props.onClick()
  tree = inst.render()
  assert.equal(h.hasActiveInlineConfirm(), true)

  // Wire a realistic confirm-bar DOM ref so inlineConfirmOwnsKeyboard enforces bar.contains(activeElement).
  const cancelBtn = { tagName: 'BUTTON' }
  const confirmBarEl = {
    isConnected: true,
    contains: node => node === cancelBtn,
  }
  const barNode = all(tree, n => n.props && 'data-inline-confirm' in n.props)[0]
  assert.ok(barNode && barNode.props.ref, 'expected confirm bar ref')
  barNode.props.ref.current = confirmBarEl

  // 2. Register browser-pane transient layer (INLINE_ACTION, no when) AFTER the confirm bar.
  browserPickedOpen = true
  inst.render()

  // 3. When focus is outside the confirm bar (e.g. in browser-pane note input), Escape closes browser-pane layer only.
  h.document.activeElement = { tagName: 'INPUT' }
  assert.equal(h.dispatchKey('Escape').defaultPrevented, true)
  assert.equal(browserClosed, 1)
  assert.equal(h.hasActiveInlineConfirm(), true)

  // 4. Re-open browser-pane layer AFTER confirm bar, then move focus back to confirm bar's Cancel button.
  browserPickedOpen = true
  inst.render()
  h.document.activeElement = cancelBtn

  // 5. While a higher-priority MENU (15) is open, MENU still beats INLINE_CONFIRM (13).
  menuOpen = true
  inst.render()
  assert.equal(h.dispatchKey('Escape').defaultPrevented, true)
  assert.equal(menuClosed, 1)
  assert.equal(browserClosed, 1)
  assert.equal(h.hasActiveInlineConfirm(), true)

  // 6. With MENU closed and focus on confirm bar's Cancel button, Escape cancels the confirm bar instead of browser-pane layer.
  inst.render()
  assert.equal(h.dispatchKey('Escape').defaultPrevented, true)
  inst.render()
  assert.equal(h.hasActiveInlineConfirm(), false)
  assert.equal(browserClosed, 1)
  inst.unmount()
})

test('clicking card whitespace or enclosing Inbox row keeps Escape cancelling inline confirm without closing parent surface', () => {
  const h = loadHarness()
  let parentClosed = 0
  const inboxRow = { tagName: 'ARTICLE', contains: node => node === inboxRow || node === cardWhitespace }
  const cardWhitespace = { tagName: 'DIV' }
  const otherCardBtn = { tagName: 'BUTTON' }
  const confirmBarEl = {
    isConnected: true,
    contains: () => false,
    closest: selector => (selector === '.bt-ib-row' ? inboxRow : null),
  }

  function Host() {
    h.useEscape(() => { parentClosed += 1 }, true, { priority: h.ESCAPE_PRIORITY.ISLAND })
    return h.react.createElement(h.DeepViewActions, {
      actions: [{
        key: 'full',
        label: 'Full access',
        variant: 'danger',
        confirm: { prompt: 'Grant full access?', confirmLabel: 'Confirm full access' },
        onClick: () => {},
      }],
    })
  }

  const inst = h.mount(Host, {})
  const openConfirm = () => {
    const t1 = inst.render()
    all(t1, n => n.type === 'button' && textOf(n) === 'Full access')[0].props.onClick()
    const t2 = inst.render()
    const barNode = all(t2, n => n.props && 'data-inline-confirm' in n.props)[0]
    barNode.props.ref.current = confirmBarEl
  }

  // Case 1: focus moves to enclosing Inbox article.bt-ib-row -> Escape cancels inline confirm, NOT parent Island/Inbox.
  openConfirm()
  h.document.activeElement = inboxRow
  assert.equal(h.dispatchKey('Escape').defaultPrevented, true)
  inst.render()
  assert.equal(h.hasActiveInlineConfirm(), false)
  assert.equal(parentClosed, 0)

  // Case 2: focus moves to document.body (e.g. clicking whitespace in chat/Island) -> Escape cancels inline confirm.
  openConfirm()
  h.document.activeElement = { tagName: 'BODY' }
  assert.equal(h.dispatchKey('Escape').defaultPrevented, true)
  inst.render()
  assert.equal(h.hasActiveInlineConfirm(), false)
  assert.equal(parentClosed, 0)

  // Case 3: focus moves to another interactive button outside the card -> Escape yields to parent layer.
  openConfirm()
  h.document.activeElement = otherCardBtn
  assert.equal(h.dispatchKey('Escape').defaultPrevented, true)
  inst.render()
  assert.equal(h.hasActiveInlineConfirm(), true)
  assert.equal(parentClosed, 1)
  inst.unmount()
})

test('useStepDrafts does not leak previous index into new visited when resetKey and index change in the same render', () => {
  const h = loadHarness()
  const stepsA = [{ id: 'a1' }, { id: 'a2' }]
  const stepsB = [{ id: 'b1' }, { id: 'b2' }]
  let latest = null

  function Host({ resetKey, steps }) {
    latest = h.useStepDrafts(steps, { resetKey })
    return null
  }

  const inst = h.mount(Host, { resetKey: 'keyA', steps: stepsA })
  inst.render({ resetKey: 'keyA', steps: stepsA })
  assert.equal(latest.index, 0)
  assert.equal(latest.allVisited, false)

  // Change index to 1 and resetKey to keyB before committing the next render (same-render transition).
  latest.setIndex(1)
  inst.render({ resetKey: 'keyB', steps: stepsB })
  inst.render({ resetKey: 'keyB', steps: stepsB })

  assert.equal(latest.stateKey, 'keyB')
  assert.equal(latest.index, 0)
  assert.deepEqual([...latest.visited], [0])
  assert.equal(latest.allVisited, false)
  inst.unmount()
})

