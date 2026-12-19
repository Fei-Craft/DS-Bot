import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { DeepView, DeepViewActions, hasActiveInlineConfirm } from './src/client/ui/deep-view.js'",
      "export { DeepViewOptions, DeepViewStepPager, useStepDrafts } from './src/client/ui/deep-view-blocks.js'",
      "export { AppAccessCard } from './src/client/approval-card.js'",
      "export { PendingHandoff } from './src/client/handoff-card.js'",
      "export { PendingQuestion, QuestionCard } from './src/client/questions.js'",
      "export { ESCAPE_PRIORITY, useEscape } from './src/client/overlay-hooks.js'",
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

  const document = {
    activeElement: { tagName: 'BODY' },
    querySelector: () => null,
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
      return { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}:c`) } }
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

  return { ...mod.exports, mount, dispatchKey, react }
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
  const prevBtn = () => all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Previous question')[0]
  const nextBtn = () => all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Next question')[0]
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
  assert.equal(all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Previous question').length, 0)
  inst.unmount()
})
