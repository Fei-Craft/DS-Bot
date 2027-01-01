import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const code = await loadClientBundle(`
  export * from './src/client/ui/index.js'
  export { IslandLiveNodes, useIslandLiveRegion } from './src/client/ui/island-live.js'
  export { BlueprintCard } from './src/client/deep-view-blueprint.js'
  export { ESCAPE_PRIORITY, useEscape } from './src/client/overlay-hooks.js'
`)

function loadUi(extraGlobals = {}) {
  const fake = makeStatefulReact()
  const mod = { exports: {} }
  const globals = {
    document: { activeElement: null, body: null, addEventListener() {}, removeEventListener() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    requestAnimationFrame: fn => { fn(); return 1 },
    cancelAnimationFrame() {},
    ...extraGlobals,
  }
  const ReactDOM = { createPortal: node => node }
  const fn = new Function('module', 'exports', 'require', 'document', 'window', 'requestAnimationFrame', 'cancelAnimationFrame', code)
  fn(mod, mod.exports, id => (id === 'react-dom' ? ReactDOM : fake.React), globals.document, globals.window, globals.requestAnimationFrame, globals.cancelAnimationFrame)
  const render = (Component, props, ...children) => fake.render(fake.React.createElement(Component, props, ...children))
  return { ui: mod.exports, fake, h: fake.React.createElement, render }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

test('UI_CSS bundles all canonical carrier stylesheets', () => {
  const { ui } = loadUi()
  assert.match(ui.UI_CSS, /\.bt-island-pod-bar/)
  assert.match(ui.UI_CSS, /\.bt-q\{/)
  assert.match(ui.UI_CSS, /\.bt-q-error\{/)
  assert.doesNotMatch(ui.UI_CSS, /\.bt-q-dock\b/)
  assert.doesNotMatch(ui.UI_CSS, /\.bt-q-raised\b/)
  assert.doesNotMatch(ui.UI_CSS, /\.bt-card-dock\b/)
  assert.match(ui.UI_CSS, /\.bt-slider-row/)
  assert.match(ui.UI_CSS, /\.bt-ui-dialog-mask/)
  assert.match(ui.UI_CSS, /\.bt-ui-search/)
})

test('DeepView renders one card anatomy for host cards, settled cards and show_view blueprints', () => {
  const { ui, render } = loadUi()
  const clicks = []
  let dismissed = 0
  const tree = render(ui.DeepView, {
    title: 'Confirm action',
    detail: 'Runs a command',
    error: 'Failed once',
    onDismiss: () => { dismissed += 1 },
    buttons: [
      { label: 'Cancel', variant: 'secondary', onClick: () => clicks.push('cancel') },
      { label: 'Allow', variant: 'primary', onClick: () => clicks.push('allow') },
    ],
  })
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('bt-q-dock')).length, 0)
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('bt-q-raised')).length, 0)
  assert.equal(textOf(findAll(tree, n => n.props?.className === 'bt-q-title')[0]), 'Confirm action')
  assert.equal(textOf(findAll(tree, n => n.props?.className === 'bt-q-error')[0]), 'Failed once')
  const dismissBtn = findAll(tree, n => n.props?.className === 'bt-q-x')[0]
  dismissBtn.props.onClick()
  assert.equal(dismissed, 1)
  const allowBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Allow')[0]
  allowBtn.props.onClick()
  assert.deepEqual(clicks, ['allow'])

  const settled = render(ui.DeepView, {
    settled: true,
    expandable: true,
    title: 'Action approved',
    checked: true,
    answered: true,
    headerAction: { type: 'button', props: { type: 'button', className: 'bt-extra' }, children: ['Extra'] },
  })
  assert.equal(findAll(settled, n => String(n.props?.className ?? '').includes('bt-q-settled')).length, 1)
  assert.equal(findAll(settled, n => n.props?.className === 'bt-q-check').length, 1)
  // SettledFrame head uses <div role="button"> (never nested <button> / <p>) with headerAction as sibling.
  const settledHead = findAll(settled, n => /(^| )bt-q-head( |$)/.test(String(n.props?.className ?? '')))[0]
  assert.equal(settledHead.type, 'div')
  assert.equal(settledHead.props.role, 'button')
  assert.equal(findAll(settledHead, n => n.type === 'button').length, 0, 'no nested <button> inside settled head')

  // A show_view blueprint wears the very same DeepView frame via BlueprintCard.
  let viewDismissed = 0
  const blueprint = render(ui.BlueprintCard, {
    title: 'Pick a lane',
    view: { type: 'options', id: 'lane', options: ['Fast', 'Careful'] },
    onDismiss: () => { viewDismissed += 1 },
  })
  const frame = findAll(blueprint, n => /(^| )bt-q( |$)/.test(String(n.props?.className ?? '')))
  assert.equal(frame.length, 1)
  assert.match(frame[0].props.className, /bt-view-card/)
  assert.equal(textOf(findAll(blueprint, n => n.props?.className === 'bt-q-title')[0]), 'Pick a lane')
  assert.equal(findAll(blueprint, n => /(^| )dv-q( |$)/.test(String(n.props?.className ?? ''))).length, 0, 'no second card frame inside')
  assert.equal(findAll(blueprint, n => String(n.props?.className || '').split(/\s+/).includes('dv-q-opt')).length, 2)
  findAll(blueprint, n => n.props?.className === 'bt-q-x')[0].props.onClick()
  assert.equal(viewDismissed, 1)
})

test('Slider supports both continuous numeric mode and discrete stops mode without double-firing onCommit', () => {
  const { ui, render } = loadUi()
  const changes = []
  const commits = []
  let focused = 0
  const continuous = render(ui.Slider, {
    label: 'Font size',
    value: 14,
    min: 12,
    max: 20,
    step: 2,
    delay: 0,
    onChange: v => changes.push(v),
    onCommit: v => commits.push(v),
  })
  const sliderEl = findAll(continuous, n => n.props?.role === 'slider')[0]
  assert.equal(sliderEl.props['aria-valuenow'], 14)
  sliderEl.props.onKeyDown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} })
  sliderEl.props.onKeyDown({ key: 'End', preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(changes, [16, 20])
  assert.deepEqual(commits, [16, 20])

  const target = { focus() { focused += 1 }, setPointerCapture() {} }
  sliderEl.props.onPointerDown({ button: 0, pointerId: 1, clientX: 50, preventDefault() {}, currentTarget: target })
  sliderEl.props.onPointerUp({ pointerId: 1 })
  assert.equal(focused, 1, 'onPointerDown focuses the slider track for keyboard navigation')
  assert.equal(commits.length, 3, 'continuous slider with delay=0 commits once per interaction without double-firing on pointerup')

  const picked = []
  const stepped = render(ui.Slider, {
    label: 'Thinking',
    headerLabel: 'Thinking',
    stops: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
    value: 'low',
    onChange: v => picked.push(v),
    onReset: () => picked.push('reset'),
  })
  const stepSlider = findAll(stepped, n => n.props?.role === 'slider')[0]
  assert.equal(stepSlider.props['aria-valuetext'], 'Low')
  stepSlider.props.onKeyDown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} })
  const resetBtn = findAll(stepped, n => String(n.props?.className ?? '').includes('bt-slider-reset'))[0]
  resetBtn.props.onClick()
  assert.deepEqual(picked, ['high', 'reset'])
})

test('Dialog provides primary-button backdrop close, scrim isolation, frameless mask marker, and ARIA dialog semantics', () => {
  const { ui, render } = loadUi()
  let closed = 0
  const tree = render(ui.Dialog, {
    open: true,
    label: 'Example dialog',
    title: 'Settings',
    onClose: () => { closed += 1 },
  })
  const mask = findAll(tree, n => n.props?.['data-bt-dialog-mask'] === '')[0]
  assert.ok(mask, 'Dialog renders data-bt-dialog-mask')
  const dlg = findAll(tree, n => n.props?.role === 'dialog')[0]
  assert.equal(dlg.props['aria-modal'], true)
  assert.equal(dlg.props['aria-label'], 'Example dialog')
  mask.props.onMouseDown({ button: 2, target: mask, currentTarget: mask })
  assert.equal(closed, 0, 'right-click on backdrop does not close dialog')
  mask.props.onMouseDown({ button: 0, target: mask, currentTarget: mask })
  assert.equal(closed, 1)
  assert.equal(render(ui.Dialog, { open: false, leaving: false, label: 'Hidden' }), null)

  let scrimClosed = 0
  const scrimTree = render(ui.Dialog, {
    open: true,
    scrimClassName: 'bt-scrim',
    label: 'Scrim dialog',
    onClose: () => { scrimClosed += 1 },
  })
  const scrimMask = findAll(scrimTree, n => n.props?.['data-has-scrim'] === '')[0]
  assert.ok(scrimMask, 'Dialog marks data-has-scrim when scrimClassName is set')
  const scrimEl = findAll(scrimTree, n => n.props?.['data-bt-dialog-scrim'] === '')[0]
  assert.ok(scrimEl)
  scrimEl.props.onClick()
  assert.equal(scrimClosed, 1)
})

test('DynamicIsland omits top pill wrapper when pill is null and IslandPager ignores modified/typing arrows', () => {
  const winListeners = {}
  const { ui, h, render } = loadUi({
    window: {
      addEventListener(type, fn) { winListeners[type] = fn },
      removeEventListener(type) { delete winListeners[type] },
    },
  })
  const standalone = render(ui.DynamicIsland, {
    pill: null,
    pods: [{ id: 'conn', node: h(ui.IslandPod, { dotTone: 'warn', label: 'Reconnecting…', expandable: false }) }],
  })
  assert.equal(findAll(standalone, n => n.props?.className === 'bt-island-top').length, 0)
  assert.equal(findAll(standalone, n => n.props?.['data-no-pill'] === '').length, 1)

  let steps = 0
  render(ui.IslandPager, { count: 3, index: 0, onStep: delta => { steps += delta } })
  assert.equal(typeof winListeners.keydown, 'function')
  winListeners.keydown({ key: 'ArrowLeft', altKey: true, target: { tagName: 'INPUT' }, preventDefault() {} })
  winListeners.keydown({ key: 'ArrowRight', metaKey: true, target: { tagName: 'BODY' }, preventDefault() {} })
  assert.equal(steps, 0, 'modified or typing Arrow keys do not step IslandPager')
  winListeners.keydown({ key: 'ArrowRight', target: { tagName: 'BODY' }, preventDefault() {} })
  assert.equal(steps, 1)
})

test('DynamicIsland, IslandPod, IslandPanel, and IslandPager compose cleanly', () => {
  const { ui, h, render } = loadUi()
  let podClicks = 0
  let page = 0
  const tree = render(ui.DynamicIsland, {
    expanded: true,
    pill: h('span', { className: 'bt-pill' }, 'Bot'),
    pods: [{
      id: 'review',
      open: true,
      node: h(ui.IslandPod, {
        dotTone: 'star',
        label: 'Suggestions',
        count: 3,
        open: true,
        onClick: () => { podClicks += 1 },
        panel: h(ui.IslandPanel, {
          label: 'Suggestions',
          footer: h(ui.IslandPager, {
            index: 0,
            count: 3,
            onStep: delta => { page += delta },
          }),
        }, 'Body'),
      }),
    }],
  })
  assert.ok(findAll(tree, n => n.props?.['data-open'] === true).length >= 1)
  const podBtn = findAll(tree, n => String(n.props?.className ?? '').includes('bt-island-pod-bar'))[0]
  podBtn.props.onClick()
  assert.equal(podClicks, 1)
  const nextBtn = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Next')[0]
  nextBtn.props.onClick()
  assert.equal(page, 1)
})

test('useIslandExit keeps the closing panel in the same .bt-island-slot without remounting and clears inert on reopen', () => {
  const { ui, h, render } = loadUi()
  const prevElement = globalThis.Element
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextTimerId = 1
  const fakeNode = { inert: false, offsetWidth: 520 }
  function Harness({ open, panel }) {
    return ui.useIslandExit(open, panel)
  }
  try {
    globalThis.Element = { prototype: { animate() {} } }
    globalThis.setTimeout = (cb) => {
      const id = nextTimerId++
      timers.set(id, cb)
      return id
    }
    globalThis.clearTimeout = (id) => { timers.delete(id) }

    // 1. Open state mounts panel inside .bt-island-slot (not closing, inert=false)
    const openTree = render(Harness, { open: true, panel: h('div', { className: 'bt-island-panel' }, 'Live') })
    assert.equal(openTree.type, 'div')
    assert.equal(openTree.props.className, 'bt-island-slot')
    assert.equal(openTree.props['data-closing'], undefined)
    openTree.props.ref(fakeNode)
    assert.equal(fakeNode.inert, false)
    // Re-open cycle lets useLayoutEffect observe slotRef.current.offsetWidth after ref attachment
    render(Harness, { open: false, panel: null })
    for (const cb of [...timers.values()]) cb()
    render(Harness, { open: true, panel: h('div', { className: 'bt-island-panel' }, 'Live') })

    // 2. Close keeps the EXACT same .bt-island-slot wrapper type with data-closing, frozen width, + inert=true
    const closeTree = render(Harness, { open: false, panel: null })
    assert.equal(closeTree.type, 'div')
    assert.equal(closeTree.props.className, 'bt-island-slot')
    assert.equal(closeTree.props['data-closing'], true)
    assert.equal(closeTree.props['aria-hidden'], true)
    assert.equal(closeTree.props.style?.['--bt-slot-w'], '520px')
    assert.equal(textOf(closeTree), 'Live')
    closeTree.props.ref(fakeNode)
    assert.equal(fakeNode.inert, true)
    assert.equal(timers.size, 1)

    // 3. CSS defines --bt-slot-w, hides non-last closing slots, and reverses smoothly via transition
    assert.match(ui.ISLAND_CSS, /:where\(\.bt-island-slot\)\{--bt-slot-w:100%;[^}]*transition:opacity \.2s ease-out,translate var\(--bt-spring-tap\)/)
    assert.match(ui.ISLAND_CSS, /:where\(\.bt-island-slot\[data-closing\]:not\(:last-child\)\)\{display:none\}/)

    // 4. Re-opening mid-close cancels the exit timer and clears inert & data-closing
    const reopenTree = render(Harness, { open: true, panel: h('div', { className: 'bt-island-panel' }, 'Live2') })
    assert.equal(reopenTree.props.className, 'bt-island-slot')
    assert.equal(reopenTree.props['data-closing'], undefined)
    reopenTree.props.ref(fakeNode)
    assert.equal(fakeNode.inert, false)
    assert.equal(timers.size, 0)

    // 5. Close again and let the exit timer settle -> unmounts cleanly
    render(Harness, { open: false, panel: null })
    assert.equal(timers.size, 1)
    for (const cb of [...timers.values()]) cb()
    const settledTree = render(Harness, { open: false, panel: null })
    assert.equal(settledTree, null)

    // 6. Opening with null panel clears stale lastPanel so a subsequent close does not flash old content
    render(Harness, { open: true, panel: h('div', null, 'Old') })
    render(Harness, { open: true, panel: null })
    const afterNullClose = render(Harness, { open: false, panel: null })
    assert.equal(afterNullClose, null)
  } finally {
    if (prevElement === undefined) delete globalThis.Element
    else globalThis.Element = prevElement
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('controls.js primitives (Switch, SettingSection, SettingRow, StatusAlert, SearchInput) work cleanly', () => {
  const { ui, render } = loadUi()
  const toggled = []
  const sw = render(ui.Switch, { on: false, label: 'Auto approve', onChange: v => toggled.push(v) })
  const swBtn = findAll(sw, n => n.props?.role === 'switch')[0]
  assert.equal(swBtn.props['aria-checked'], false)
  swBtn.props.onClick()
  assert.deepEqual(toggled, [true])

  const queries = []
  const search = render(ui.SearchInput, { value: 'hello', onChange: v => queries.push(v) })
  assert.equal(search.type, 'div', 'SearchInput uses div container rather than label wrapping a clear button')
  const clearBtn = findAll(search, n => n.type === 'button')[0]
  clearBtn.props.onClick()
  assert.deepEqual(queries, [''])

  const alert = render(ui.StatusAlert, { error: 'Offline' })
  assert.equal(findAll(alert, n => n.props?.role === 'alert').length, 1)
})

test('IslandPod exposes polite/assertive sibling live regions without overriding interactive button role', () => {
  const { ui, render } = loadUi()

  // Default live="off" renders no .bt-sr live region.
  const offTree = render(ui.IslandPod, { label: 'Quiet pod', onClick: () => {} })
  assert.equal(findAll(offTree, n => n.props?.className === 'bt-sr').length, 0)

  // Interactive polite pod keeps native <button> without role="status" on the button itself.
  const politeTree = render(ui.IslandPod, {
    label: 'Tasks',
    count: '1/3',
    onClick: () => {},
    live: 'polite',
    announcement: 'Tasks (1/3)',
  })
  const btn = findAll(politeTree, n => n.type === 'button')[0]
  assert.ok(btn, 'interactive IslandPod renders native button')
  assert.equal(btn.props.role, undefined, 'native button must not be overridden with role="status"')
  assert.equal(btn.props['aria-live'], undefined)
  const statusNode = findAll(politeTree, n => n.props?.className === 'bt-sr')[0]
  assert.ok(statusNode, 'polite IslandPod mounts sibling .bt-sr live region')
  assert.equal(statusNode.props.role, 'status')
  assert.equal(statusNode.props['aria-live'], 'polite')
  assert.equal(statusNode.props['aria-atomic'], 'true')
  assert.equal(textOf(statusNode), 'Tasks (1/3)')

  // Non-interactive assertive pod renders role="alert" and falls back to label when announcement is omitted.
  const alertTree = render(ui.IslandPod, {
    label: 'Live updates paused: message too large',
    expandable: false,
    live: 'assertive',
  })
  const alertNode = findAll(alertTree, n => n.props?.className === 'bt-sr')[0]
  assert.ok(alertNode)
  assert.equal(alertNode.props.role, 'alert')
  assert.equal(alertNode.props['aria-live'], 'assertive')
  assert.equal(alertNode.props['aria-atomic'], 'true')
  assert.equal(textOf(alertNode), 'Live updates paused: message too large')
})

test('IslandNotice pre-mounts a polite status node, keeps visual text aria-hidden while live, and hides decorative icons', () => {
  const { ui, h, render } = loadUi()

  const hidden = render(ui.IslandNotice, { shown: false, icon: h('svg'), label: 'Memory updated' })
  const hiddenPill = findAll(hidden, n => String(n.props?.className ?? '').includes('bt-pill-mem'))[0]
  assert.equal(hiddenPill.props['aria-hidden'], true)
  const hiddenLive = findAll(hidden, n => n.props?.className === 'bt-sr')[0]
  assert.ok(hiddenLive, 'IslandNotice pre-mounts live region while hidden')
  assert.equal(hiddenLive.props.role, 'status')
  assert.equal(hiddenLive.props['aria-live'], 'polite')
  assert.equal(hiddenLive.props['aria-atomic'], 'true')
  assert.equal(textOf(hiddenLive), '')

  const visible = render(ui.IslandNotice, { shown: true, icon: h('svg'), label: 'Memory updated' })
  const visiblePill = findAll(visible, n => String(n.props?.className ?? '').includes('bt-pill-mem'))[0]
  assert.equal(visiblePill.props['aria-hidden'], true, 'visual notice stays aria-hidden when live region announces the same label')
  const iconWrap = findAll(visible, n => n.props?.className === 'bt-pill-mem-ico')[0]
  assert.equal(iconWrap.props['aria-hidden'], true, 'decorative notice icon stays aria-hidden')
  const visibleLive = findAll(visible, n => n.props?.className === 'bt-sr')[0]
  assert.equal(textOf(visibleLive), 'Memory updated')

  const quiet = render(ui.IslandNotice, { shown: true, label: 'Silent', live: 'off' })
  assert.equal(findAll(quiet, n => n.props?.className === 'bt-sr').length, 0)
  const quietPill = findAll(quiet, n => String(n.props?.className ?? '').includes('bt-pill-mem'))[0]
  assert.equal(quietPill.props['aria-hidden'], undefined, 'live="off" exposes shown notice text directly')

  // Inside IslandLiveProvider (e.g. MemoryNotice inside .bt-pill <button>), IslandNotice routes
  // announcements to the pre-mounted IslandLiveNodes outside the button instead of rendering
  // role="status" inside the button.
  const NoticeInButton = ({ shown }) => h(ui.IslandLiveProvider, null,
    h('button', { type: 'button', className: 'bt-pill' },
      h(ui.IslandNotice, { shown, icon: h('svg'), label: 'Memory updated' })))
  render(NoticeInButton, { shown: false })
  let hosted = render(NoticeInButton, { shown: false })
  const pillBtn = findAll(hosted, n => n.type === 'button' && n.props?.className === 'bt-pill')[0]
  assert.equal(findAll(pillBtn, n => n.props?.role === 'status' || n.props?.['aria-live']).length, 0, 'no live region rendered inside <button>')
  assert.equal(textOf(findAll(hosted, n => n.props?.['data-bt-island-live'] === 'polite')[0]), '')

  render(NoticeInButton, { shown: true })
  hosted = render(NoticeInButton, { shown: true })
  const pillBtnShown = findAll(hosted, n => n.type === 'button' && n.props?.className === 'bt-pill')[0]
  assert.equal(findAll(pillBtnShown, n => n.props?.role === 'status' || n.props?.['aria-live']).length, 0, 'no live region rendered inside <button> when shown')
  assert.equal(textOf(findAll(hosted, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Memory updated')

  render(NoticeInButton, { shown: false })
  hosted = render(NoticeInButton, { shown: false })
  assert.equal(textOf(findAll(hosted, n => n.props?.['data-bt-island-live'] === 'polite')[0]), '', 'hiding IslandNotice clears the pre-mounted live region')
})

test('DynamicIsland and IslandLiveProvider pre-mount empty live regions and route IslandPod announcements through them', () => {
  const { ui, h, render } = loadUi()

  // 1. DynamicIsland with no pods pre-mounts empty polite & assertive live regions.
  let tree = render(ui.DynamicIsland, {
    pill: h('button', { type: 'button', className: 'bt-pill' }, 'Bot'),
    pods: [],
  })
  const politeEmpty = findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]
  const assertiveEmpty = findAll(tree, n => n.props?.['data-bt-island-live'] === 'assertive')[0]
  assert.ok(politeEmpty, 'pre-mounts polite live region')
  assert.equal(politeEmpty.props.role, 'status')
  assert.equal(politeEmpty.props['aria-live'], 'polite')
  assert.equal(textOf(politeEmpty), '')
  assert.ok(assertiveEmpty, 'pre-mounts assertive live region')
  assert.equal(assertiveEmpty.props.role, 'alert')
  assert.equal(assertiveEmpty.props['aria-live'], 'assertive')
  assert.equal(textOf(assertiveEmpty), '')

  // 2. Mounting a polite IslandPod inside DynamicIsland updates the pre-mounted region without duplicating .bt-sr.
  const podProps = {
    pill: h('button', { type: 'button', className: 'bt-pill' }, 'Bot'),
    pods: [{
      id: 'todo',
      node: h(ui.IslandPod, { label: 'Tasks', onClick: () => {}, live: 'polite', announcement: 'Tasks (1/3)' }),
    }],
  }
  render(ui.DynamicIsland, podProps)
  tree = render(ui.DynamicIsland, podProps)
  const politeLive = findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]
  assert.equal(textOf(politeLive), 'Tasks (1/3)')
  assert.equal(findAll(tree, n => n.props?.className === 'bt-sr').length, 2, 'no duplicate per-pod .bt-sr nodes inside DynamicIsland')

  // 3. Unmounting the pod clears the pre-mounted live region back to empty so a future remount re-announces.
  render(ui.DynamicIsland, { pill: podProps.pill, pods: [] })
  tree = render(ui.DynamicIsland, { pill: podProps.pill, pods: [] })
  assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), '')

  // 4. IslandLiveProvider hosts the persistent live regions above DynamicIsland without duplicating them.
  const ProviderHarness = ({ showPod }) => h(ui.IslandLiveProvider, null,
    showPod
      ? h(ui.DynamicIsland, {
          pill: h('button', { type: 'button', className: 'bt-pill' }, 'Bot'),
          pods: [{ id: 'conn', node: h(ui.IslandPod, { label: 'Offline', live: 'assertive', expandable: false }) }],
        })
      : h('button', { type: 'button', className: 'bt-pill' }, 'Bot'))
  let hosted = render(ProviderHarness, { showPod: false })
  assert.equal(findAll(hosted, n => n.props?.['data-bt-island-live'] === 'assertive').length, 1)
  assert.equal(textOf(findAll(hosted, n => n.props?.['data-bt-island-live'] === 'assertive')[0]), '')
  render(ProviderHarness, { showPod: true })
  hosted = render(ProviderHarness, { showPod: true })
  assert.equal(findAll(hosted, n => n.props?.className === 'bt-sr').length, 2, 'DynamicIsland delegates to outer IslandLiveProvider')
  assert.equal(textOf(findAll(hosted, n => n.props?.['data-bt-island-live'] === 'assertive')[0]), 'Offline')
})

test('useIslandLiveRegion throttles rapid polite pod updates, respects livePriority, and falls back on unmount', () => {
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextTimerId = 1
  const { ui, h, render } = loadUi()
  const pill = h('button', { type: 'button', className: 'bt-pill' }, 'Bot')

  try {
    globalThis.setTimeout = (cb) => {
      const id = nextTimerId++
      timers.set(id, cb)
      return id
    }
    globalThis.clearTimeout = (id) => { timers.delete(id) }

    // 1. First polite pod announces immediately.
    const props1 = {
      pill,
      pods: [
        { id: 'todo', node: h(ui.IslandPod, { label: 'Tasks', live: 'polite', livePriority: 1, announcement: 'Tasks (1/3)' }) },
      ],
    }
    render(ui.DynamicIsland, props1)
    let tree = render(ui.DynamicIsland, props1)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Tasks (1/3)')

    // 2. Rapid concurrent updates within the throttle window coalesce and pick the higher-priority pod.
    const props2 = {
      pill,
      pods: [
        { id: 'todo', node: h(ui.IslandPod, { label: 'Tasks', live: 'polite', livePriority: 1, announcement: 'Tasks (2/3)' }) },
        { id: 'learning', node: h(ui.IslandPod, { label: 'Approval', live: 'polite', livePriority: 3, announcement: 'Awaiting approval · 1' }) },
      ],
    }
    render(ui.DynamicIsland, props2)
    tree = render(ui.DynamicIsland, props2)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Tasks (1/3)', 'rapid polite updates are throttled')
    assert.equal(timers.size, 1, 'single coalescing throttle timer scheduled')
    for (const cb of [...timers.values()]) cb()
    timers.clear()
    tree = render(ui.DynamicIsland, props2)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Awaiting approval · 1', 'highest-priority polite pod wins when throttle window flushes')

    // 3. Unmounting the active higher-priority pod within the throttle window clears the stale
    //    announcement and waits for the remaining throttle window before announcing the queued pod.
    const props3 = {
      pill,
      pods: [
        { id: 'todo', node: h(ui.IslandPod, { label: 'Tasks', live: 'polite', livePriority: 1, announcement: 'Tasks (2/3)' }) },
      ],
    }
    render(ui.DynamicIsland, props3)
    tree = render(ui.DynamicIsland, props3)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), '', 'unmounting active pod within throttle window clears stale text without bypassing throttle')
    assert.equal(timers.size, 1, 'remaining unannounced pod waits on throttle timer')
    const pendingCbs = Array.from(timers.values())
    timers.clear()
    for (const cb of pendingCbs) cb()
    tree = render(ui.DynamicIsland, props3)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Tasks (2/3)', 'unannounced remaining pod announces once throttle window flushes')

    // 4. Once that lower-priority pod has already been announced, mounting and then clearing a
    //    transient higher-priority polite notice must NOT re-announce the unchanged lower-priority pod.
    const props4 = {
      pill,
      pods: [
        { id: 'todo', node: h(ui.IslandPod, { label: 'Tasks', live: 'polite', livePriority: 1, announcement: 'Tasks (2/3)' }) },
        { id: 'notice', node: h(ui.IslandPod, { label: 'Memory', live: 'polite', livePriority: 2, announcement: 'Memory updated' }) },
      ],
    }
    render(ui.DynamicIsland, props4)
    tree = render(ui.DynamicIsland, props4)
    for (const cb of [...timers.values()]) cb()
    timers.clear()
    tree = render(ui.DynamicIsland, props4)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Memory updated')

    render(ui.DynamicIsland, props3)
    tree = render(ui.DynamicIsland, props3)
    assert.equal(timers.size, 0, 'clearing higher-priority polite pod leaves no pending throttle timer')
    assert.equal(
      textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]),
      '',
      'clearing transient higher-priority polite notice clears live region instead of re-announcing unchanged lower-priority pod',
    )
  } finally {
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('DynamicIsland hoverReveal expands on focus, stays open while focus remains inside, and collapses on blur or Escape with focus return', () => {
  const docListeners = new Map()
  const fakeDoc = {
    activeElement: null,
    body: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn) },
  }
  const winListeners = new Map()
  const fakeWin = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn) },
  }
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextTimerId = 1
  const { ui, h, render } = loadUi({ document: fakeDoc, window: fakeWin })
  const props = {
    hoverReveal: true,
    pill: h('button', { type: 'button', className: 'bt-pill' }, 'Bot'),
    compactBadge: h('span', { className: 'bt-island-chip' }, '2'),
    pods: [{ id: 't1', node: h(ui.IslandPod, { label: 'Background task', onClick: () => {} }) }],
  }
  const insideNode = { id: 'inside' }
  const podChildNode = { id: 'pod-child' }
  const outsideNode = { id: 'outside' }
  let topFocusCount = 0
  let currentTree = null
  const topButton = {
    id: 'top-btn',
    focus() {
      topFocusCount += 1
      fakeDoc.activeElement = topButton
      // Simulate synchronous focusin bubbling to .bt-island onFocus.
      currentTree?.props?.onFocus?.()
    },
  }
  const fakePodsEl = {
    contains: node => node === podChildNode,
  }
  const fakeIslandEl = {
    contains: node => node === insideNode || node === podChildNode || node === topButton,
    querySelector: sel => (sel.includes('.bt-goal-pod') ? fakePodsEl : sel.includes('.bt-island-top') ? topButton : null),
    getAnimations: () => [],
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    style: {},
    dataset: {},
  }

  try {
    globalThis.setTimeout = (cb) => {
      const id = nextTimerId++
      timers.set(id, cb)
      return id
    }
    globalThis.clearTimeout = (id) => { timers.delete(id) }

    // 1. Starts compact before focus or hover (pods stay mounted but hidden/aria-hidden/inert).
    let tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], true)
    const compactPods = findAll(tree, n => n.props?.className === 'bt-goal-pod')
    assert.equal(compactPods.length, 1, 'pods wrapper stays mounted in compact mode for live status continuity')
    assert.equal(compactPods[0].props.hidden, true)
    assert.equal(compactPods[0].props['aria-hidden'], true)
    const fakeCompactPods = { inert: false }
    assert.equal(typeof compactPods[0].props.ref, 'object', 'podsEl uses a stable ref object instead of an inline callback')
    compactPods[0].props.ref.current = fakeCompactPods
    tree.props.ref.current = fakeIslandEl

    // 1b. Mouse-click focus (:focus-visible === false) must NOT expand hoverReveal pods.
    tree.props.onFocus({ target: { matches: () => false } })
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], true, 'pointer focus must not stick hoverReveal open')
    assert.equal(findAll(tree, n => n.props?.className === 'bt-goal-pod')[0]?.props.hidden, true)

    // 2. Keyboard focus (:focus-visible === true) expands hoverReveal pods.
    tree.props.onFocus({ target: { matches: sel => sel === ':focus-visible' } })
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], undefined)
    const revealedPods = findAll(tree, n => n.props?.className === 'bt-goal-pod')
    assert.equal(revealedPods.length, 1)
    assert.equal(revealedPods[0].props.hidden, undefined)
    assert.equal(revealedPods[0].props['aria-hidden'], undefined)
    assert.equal(revealedPods[0].props.ref, compactPods[0].props.ref, 'podsEl ref object stays stable across renders')
    assert.equal(fakeCompactPods.inert, false)

    // 3. Blurring to a descendant inside the island keeps pods open.
    tree.props.onBlur({ relatedTarget: insideNode })
    assert.equal(timers.size, 0)
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], undefined)

    // 4. WebKit null relatedTarget while activeElement is still inside keeps pods open after timer.
    fakeDoc.activeElement = insideNode
    tree.props.onBlur({ relatedTarget: null })
    assert.equal(timers.size, 1)
    for (const cb of [...timers.values()]) cb()
    timers.clear()
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], undefined)

    // 5. Blurring outside the island collapses after timer.
    fakeDoc.activeElement = outsideNode
    tree.props.onBlur({ relatedTarget: outsideNode })
    assert.equal(timers.size, 1)
    for (const cb of [...timers.values()]) cb()
    timers.clear()
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], true)
    assert.equal(fakeCompactPods.inert, true, 'useInert marks podsEl inert when collapsing to compact')

    // 6. Re-focusing inside an expanded pod and pressing Escape collapses hoverReveal pods
    //    AND returns focus to the .bt-island-top button without re-expanding pods.
    tree.props.onFocus()
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], undefined)
    assert.equal(fakeCompactPods.inert, false, 'useInert releases podsEl inert when re-expanding')
    const podsNode = findAll(tree, n => n.props?.className === 'bt-goal-pod')[0]
    if (podsNode?.props?.ref && typeof podsNode.props.ref === 'object') podsNode.props.ref.current = fakePodsEl
    fakeDoc.activeElement = podChildNode
    const keydownHandlers = [...(winListeners.get('keydown') ?? []), ...(docListeners.get('keydown') ?? [])]
    assert.ok(keydownHandlers.length > 0, 'Escape listener mounted while hoverReveal is expanded')
    for (const fn of keydownHandlers) {
      fn({ key: 'Escape', defaultPrevented: false, isComposing: false, preventDefault() {}, stopPropagation() {} })
    }
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], true, 'Escape collapses hoverReveal pods without re-expanding on focus return')
    assert.equal(topFocusCount, 1, 'Escape returns focus to .bt-island-top trigger button')
    assert.equal(fakeDoc.activeElement, topButton)

    // 7. Outside pointerdown collapses pods without yanking focus back to .bt-island-top.
    tree.props.onFocus()
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    fakeDoc.activeElement = podChildNode
    const pointerHandlers = [...(docListeners.get('pointerdown') ?? [])]
    for (const fn of pointerHandlers) fn({ target: outsideNode })
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], true)
    assert.equal(topFocusCount, 1, 'outside pointerdown does not steal focus back to .bt-island-top')

    // 8. Hovering, clicking inside a revealed pod (:focus-visible === false so focused stays false),
    //    and moving pointer away restores focus to .bt-island-top before unmounting podsEl.
    tree.props.onMouseEnter()
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], undefined)
    const hoveredPodsNode = findAll(tree, n => n.props?.className === 'bt-goal-pod')[0]
    if (hoveredPodsNode?.props?.ref && typeof hoveredPodsNode.props.ref === 'object') hoveredPodsNode.props.ref.current = fakePodsEl
    tree.props.onFocus({ target: { matches: () => false } })
    fakeDoc.activeElement = podChildNode
    tree.props.onMouseLeave()
    assert.equal(timers.size, 1)
    for (const cb of [...timers.values()]) cb()
    timers.clear()
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], true, 'mouse leave collapses hoverReveal pods')
    assert.equal(topFocusCount, 2, 'mouse leave restores focus to .bt-island-top instead of dropping it to body')
    assert.equal(fakeDoc.activeElement, topButton)

    // 9. Toggling hasPods to false clears pending leaveTimer/blurTimer so a stale timer
    //    cannot collapse a freshly revealed island when pods return within 180ms.
    tree.props.onMouseEnter()
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    tree.props.onMouseLeave()
    tree.props.onFocus({ target: { matches: sel => sel === ':focus-visible' } })
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    tree.props.onBlur({ relatedTarget: outsideNode })
    assert.equal(timers.size, 1, 'blurTimer is pending before hasPods toggles false')
    tree = render(ui.DynamicIsland, { ...props, pods: [] })
    currentTree = tree
    assert.equal(timers.size, 0, 'clearing hasPods cancels pending leaveTimer/blurTimer')
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    tree.props.onMouseEnter()
    tree = render(ui.DynamicIsland, props)
    currentTree = tree
    assert.equal(tree.props['data-compact'], undefined, 're-revealed island stays open')
  } finally {
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('standalone DynamicIsland provides IslandLiveContext to IslandNotice inside pill', () => {
  const { ui, h, render } = loadUi()
  const props = {
    pill: h('button', { type: 'button', className: 'bt-pill' },
      h(ui.IslandNotice, { shown: true, icon: h('svg'), label: 'Memory updated' })),
    pods: [{ id: 'p1', node: h(ui.IslandPod, { label: 'Tasks (1/2)', live: 'polite', livePriority: 1 }) }],
  }
  render(ui.DynamicIsland, props)
  const tree = render(ui.DynamicIsland, props)
  const pillBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-pill')[0]
  assert.ok(pillBtn, 'pill button rendered')
  assert.equal(findAll(pillBtn, n => n.props?.role === 'status' || n.props?.role === 'alert').length, 0,
    'IslandNotice inside standalone DynamicIsland pill must not mount role="status" inside <button>')
  const polite = findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]
  assert.ok(polite, 'standalone DynamicIsland mounts polite IslandLiveNodes')
  assert.equal(textOf(polite), 'Memory updated', 'IslandNotice routes its announcement to DynamicIsland live region')
})

test('IslandPod updating liveText to empty clears its token instead of re-announcing a lower-priority pod', () => {
  const { ui, h, render } = loadUi()
  const prevNow = Date.now
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  let now = 5000
  const timers = new Map()
  let nextId = 1
  const Host = ({ showHigh, highText }) => h(ui.IslandLiveProvider, null,
    h(ui.IslandPod, { label: 'Tasks (1/2)', live: 'polite', livePriority: 1 }),
    showHigh ? h(ui.IslandPod, { label: highText, live: 'polite', livePriority: 3 }) : null)

  try {
    Date.now = () => now
    globalThis.setTimeout = (cb) => { const id = nextId++; timers.set(id, cb); return id }
    globalThis.clearTimeout = (id) => { timers.delete(id) }

    // 1. Mount low-priority pod first and wait for it to announce.
    render(Host, { showHigh: false, highText: '' })
    let tree = render(Host, { showHigh: false, highText: '' })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Tasks (1/2)')

    // 2. Mount higher-priority pod alongside it after throttle window.
    now += 1500
    render(Host, { showHigh: true, highText: 'Alert' })
    tree = render(Host, { showHigh: true, highText: 'Alert' })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Alert')

    // 3. Clear higher-priority pod text to '' while keeping live='polite'.
    now += 1500
    render(Host, { showHigh: true, highText: '' })
    tree = render(Host, { showHigh: true, highText: '' })
    for (const cb of [...timers.values()]) cb()
    timers.clear()
    tree = render(Host, { showHigh: true, highText: '' })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), '',
      'clearing high-priority pod text must not re-announce already-announced lower-priority pod')
  } finally {
    Date.now = prevNow
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('Dialog confirm variant defaults to ALERT layer, alertdialog role, sm size, and first-class ariaDescribedBy', () => {
  const { ui, render } = loadUi()
  const tree = render(ui.Dialog, {
    open: true,
    variant: 'confirm',
    ariaLabelledBy: 't-id',
    ariaDescribedBy: 'd-id',
    title: 'Reset all?',
    onClose: () => {},
  })
  const mask = findAll(tree, n => n.props?.['data-bt-dialog-mask'] === '')[0]
  assert.equal(mask.props['data-layer'], 'ALERT')
  assert.equal(mask.props['data-variant'], 'confirm')
  const dlg = findAll(tree, n => n.props?.role === 'alertdialog')[0]
  assert.ok(dlg, 'confirm variant defaults role to alertdialog')
  assert.equal(dlg.props['aria-modal'], true)
  assert.equal(dlg.props['aria-labelledby'], 't-id')
  assert.equal(dlg.props['aria-describedby'], 'd-id')
  assert.match(dlg.props.className, /\bbt-ui-dialog-sm\b/)
})

test('useIslandLiveRegion announces lower-priority polite pods while a higher-priority pod stays mounted and toggles repeat text', () => {
  const { ui, h, render } = loadUi()
  const prevNow = Date.now
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  let now = 10000
  const timers = new Map()
  let nextId = 1

  const Host = ({ showGoal, todoText, noticeText, connText }) => h(ui.IslandLiveProvider, null,
    showGoal ? h(ui.IslandPod, { label: 'Goal active', live: 'polite', livePriority: 3 }) : null,
    todoText ? h(ui.IslandPod, { label: todoText, live: 'polite', livePriority: 1 }) : null,
    noticeText ? h(ui.IslandNotice, { shown: true, label: noticeText, live: 'polite', livePriority: 2 }) : null,
    connText ? h(ui.IslandPod, { label: connText, live: 'polite', livePriority: 4 }) : null)

  try {
    Date.now = () => now
    globalThis.setTimeout = (cb) => { const id = nextId++; timers.set(id, cb); return id }
    globalThis.clearTimeout = (id) => { timers.delete(id) }

    // 1. Mount persistent priority-3 pod (e.g. ClassicGoalIslandPod / ApprovalIslandPod).
    render(Host, { showGoal: true, todoText: '', noticeText: '', connText: '' })
    let tree = render(Host, { showGoal: true, todoText: '', noticeText: '', connText: '' })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Goal active')

    // 2. After throttle window, lower-priority TodoIslandPod updates -> MUST announce instead of being starved.
    now += 1500
    render(Host, { showGoal: true, todoText: 'Tasks (1/3)', noticeText: '', connText: '' })
    tree = render(Host, { showGoal: true, todoText: 'Tasks (1/3)', noticeText: '', connText: '' })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Tasks (1/3)')

    // 3. Transient priority-2 MemoryNotice mounts after throttle window while priority-3 goal is still mounted -> MUST announce.
    now += 1500
    render(Host, { showGoal: true, todoText: 'Tasks (1/3)', noticeText: 'Memory updated', connText: '' })
    tree = render(Host, { showGoal: true, todoText: 'Tasks (1/3)', noticeText: 'Memory updated', connText: '' })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Memory updated')

    // 4. Clearing transient notice leaves no unannounced entries and must NOT re-announce stale pods or arm a timer.
    now += 1500
    render(Host, { showGoal: true, todoText: 'Tasks (1/3)', noticeText: '', connText: '' })
    tree = render(Host, { showGoal: true, todoText: 'Tasks (1/3)', noticeText: '', connText: '' })
    assert.equal(timers.size, 0, 'no throttle timer armed when no unannounced polite entries remain')
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), '')

    // 5. High-priority reconnect arriving immediately after clearing notice is not delayed by a poisoned meta.lastAt.
    render(Host, { showGoal: true, todoText: 'Tasks (1/3)', noticeText: '', connText: 'Reconnecting…' })
    tree = render(Host, { showGoal: true, todoText: 'Tasks (1/3)', noticeText: '', connText: 'Reconnecting…' })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Reconnecting…')

    // 6. Newly unannounced entry repeating exact current text toggles zero-width space so SR re-announces.
    now += 1500
    render(Host, { showGoal: true, todoText: 'Reconnecting…', noticeText: '', connText: 'Reconnecting…' })
    tree = render(Host, { showGoal: true, todoText: 'Reconnecting…', noticeText: '', connText: 'Reconnecting…' })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Reconnecting…\u200B')
  } finally {
    Date.now = prevNow
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('DynamicIsland hoverReveal transfers focus on Shift+Tab onto compactBadge and keeps live pods reporting while compact', () => {
  const fakeDoc = { activeElement: null, body: { id: 'body' }, addEventListener() {}, removeEventListener() {} }
  const { ui, h, render } = loadUi({ document: fakeDoc })

  const compactBadgeBtn = { id: 'compact-badge', matches: sel => sel === ':focus-visible' }
  const podBtn = {
    id: 'pod-btn',
    focusCalls: 0,
    focus() {
      this.focusCalls += 1
      fakeDoc.activeElement = this
    },
  }
  const topBtn = {
    id: 'top-btn',
    focusCalls: 0,
    focus() {
      this.focusCalls += 1
      fakeDoc.activeElement = this
    },
  }
  let compactBadgeMounted = true
  const fakePodsEl = {
    inert: false,
    querySelectorAll: () => [podBtn],
    contains: node => node === podBtn,
  }
  const fakeIslandEl = {
    contains: node => node === topBtn || node === podBtn || (compactBadgeMounted && node === compactBadgeBtn),
    querySelector: sel => (sel.includes('.bt-goal-pod') ? fakePodsEl : sel.includes('.bt-island-top') ? topBtn : null),
    getAnimations: () => [],
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    style: {},
    dataset: {},
  }

  const makeProps = (label) => ({
    hoverReveal: true,
    pill: h('button', { type: 'button', className: 'bt-pill' }, 'Bot'),
    compactBadge: h('button', { type: 'button', className: 'bt-island-chip' }, '1'),
    pods: [{ id: 'p1', node: h(ui.IslandPod, { label, onClick: () => {}, live: 'polite', livePriority: 1 }) }],
  })

  // 1. Compact mode keeps podsEl mounted (hidden/inert) so live pod announces while collapsed.
  render(ui.DynamicIsland, makeProps('Background task running'))
  let tree = render(ui.DynamicIsland, makeProps('Background task running'))
  assert.equal(tree.props['data-compact'], true)
  const compactPodsNode = findAll(tree, n => n.props?.className === 'bt-goal-pod')[0]
  assert.ok(compactPodsNode, 'podsEl stays mounted while compact')
  assert.equal(compactPodsNode.props.hidden, true)
  assert.equal(compactPodsNode.props['aria-hidden'], true)
  compactPodsNode.props.ref.current = fakePodsEl
  tree.props.ref.current = fakeIslandEl
  assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Background task running',
    'live pod announces even while DynamicIsland is compact')

  // 2. Shift+Tab lands on compactBadge -> expands island -> compactBadge unmounts ->
  //    browser resets activeElement to document.body -> useLayoutEffect transfers focus to podBtn.
  fakeDoc.activeElement = compactBadgeBtn
  tree.props.onFocus({ target: compactBadgeBtn })
  // Simulate React unmounting compactBadge during commit before useLayoutEffect runs.
  compactBadgeMounted = false
  fakeDoc.activeElement = fakeDoc.body
  tree = render(ui.DynamicIsland, makeProps('Background task running'))
  assert.equal(tree.props['data-compact'], undefined, 'island expanded on keyboard focus')
  assert.equal(podBtn.focusCalls, 1, 'focus transferred synchronously to last focusable pod control')
  assert.equal(fakeDoc.activeElement, podBtn, 'activeElement is inside island instead of dropped to body')
  assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Background task running',
    'revealing island does not remount pods or replay/toggle unchanged live announcement')
})

test('useIslandLiveRegion drains concurrent polite pods across throttle windows without stranding or stale replay', () => {
  const prevNow = Date.now
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  let now = 20_000
  const timers = new Map()
  let nextTimerId = 1
  const { ui, h, render } = loadUi()
  const pill = h('button', { type: 'button', className: 'bt-pill' }, 'Bot')

  try {
    Date.now = () => now
    globalThis.setTimeout = (cb, ms) => {
      const id = nextTimerId++
      timers.set(id, { cb, ms })
      return id
    }
    globalThis.clearTimeout = (id) => { timers.delete(id) }
    const flushOne = () => {
      const batch = [...timers.entries()]
      for (const [id, entry] of batch) {
        timers.delete(id)
        now += entry.ms
        entry.cb()
      }
    }

    // 1. Initial polite pod announces immediately at t=0.
    const props1 = {
      pill,
      pods: [
        { id: 'todo', node: h(ui.IslandPod, { label: 'Tasks', live: 'polite', livePriority: 1, announcement: 'Tasks (1/3)' }) },
      ],
    }
    render(ui.DynamicIsland, props1)
    let tree = render(ui.DynamicIsland, props1)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Tasks (1/3)')

    // 2. Within the 1s throttle window, two concurrent polite pods report: Approval (priority 3) and Connection (priority 4).
    now += 150
    const props2 = {
      pill,
      pods: [
        { id: 'todo', node: h(ui.IslandPod, { label: 'Tasks', live: 'polite', livePriority: 1, announcement: 'Tasks (1/3)' }) },
        { id: 'approval', node: h(ui.IslandPod, { label: 'Approval', live: 'polite', livePriority: 3, announcement: 'Alice is waiting for your approval' }) },
        { id: 'conn', node: h(ui.IslandPod, { label: 'Connection', live: 'polite', livePriority: 4, announcement: 'Reconnecting…' }) },
      ],
    }
    render(ui.DynamicIsland, props2)
    tree = render(ui.DynamicIsland, props2)
    assert.equal(timers.size, 1, 'single throttle timer armed for concurrent polite entries')

    // 3. First throttle flush announces highest-priority Connection AND re-arms timer for remaining Approval.
    flushOne()
    tree = render(ui.DynamicIsland, props2)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Reconnecting…')
    assert.equal(timers.size, 1, 'remaining unannounced polite entry re-arms throttle timer instead of stranding')

    // 4. Second throttle flush drains Approval while Connection stays mounted; no further timer remains.
    flushOne()
    tree = render(ui.DynamicIsland, props2)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Alice is waiting for your approval')
    assert.equal(timers.size, 0, 'all unannounced polite entries drained')

    // 5. Clearing Connection later does NOT replay stale Approval or Todo.
    const props3 = {
      pill,
      pods: [
        { id: 'todo', node: h(ui.IslandPod, { label: 'Tasks', live: 'polite', livePriority: 1, announcement: 'Tasks (1/3)' }) },
        { id: 'approval', node: h(ui.IslandPod, { label: 'Approval', live: 'polite', livePriority: 3, announcement: 'Alice is waiting for your approval' }) },
      ],
    }
    render(ui.DynamicIsland, props3)
    tree = render(ui.DynamicIsland, props3)
    assert.equal(timers.size, 0, 'no stale replay timer after clearing higher-priority pod')
  } finally {
    Date.now = prevNow
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('DynamicIsland hoverReveal Escape priority yields to open Dialog/Drawer and still collapses when no modal is open', () => {
  const winListeners = new Map()
  const fakeWin = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn) },
  }
  const fakeDoc = {
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  }
  const { ui, h, render } = loadUi({ document: fakeDoc, window: fakeWin })
  const pill = h('button', { type: 'button', className: 'bt-pill' }, 'Bot')
  const pods = [{ id: 't1', node: h(ui.IslandPod, { label: 'Task', onClick: () => {} }) }]

  let dialogOpen = true
  let dialogClosed = 0
  function Harness() {
    ui.useEscape(() => { dialogClosed += 1; dialogOpen = false }, dialogOpen, { priority: ui.ESCAPE_PRIORITY.DIALOG })
    return h(ui.DynamicIsland, { hoverReveal: true, pill, pods })
  }

  let tree = render(Harness, {})
  // Reveal island by hover while Dialog is open.
  tree.props.onMouseEnter()
  tree = render(Harness, {})
  assert.equal(tree.props['data-compact'], undefined, 'island is hover-revealed')

  // First Escape closes Dialog (priority 0) instead of collapsing hover-revealed island (priority -1).
  const dispatchEscape = () => {
    const ev = { key: 'Escape', defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() {} }
    for (const fn of [...(winListeners.get('keydown') ?? [])]) fn(ev)
  }
  dispatchEscape()
  tree = render(Harness, {})
  assert.equal(dialogClosed, 1, 'foreground Dialog closed first on Escape')
  assert.equal(tree.props['data-compact'], undefined, 'hover-revealed island stayed open while Dialog consumed Escape')

  // Second Escape (with Dialog closed) collapses the hover-revealed island.
  dispatchEscape()
  tree = render(Harness, {})
  assert.equal(tree.props['data-compact'], true, 'subsequent Escape collapses hover-revealed island once no Dialog is open')
})

test('DynamicIsland hoverReveal rescues focus when a mouse-opened pod closes without Escape and respects Tab vs Shift+Tab on compactBadge', () => {
  const docListeners = new Map()
  const fakeDoc = {
    activeElement: null,
    body: { id: 'body' },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn) },
  }
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextTimerId = 1
  const { ui, h, render } = loadUi({ document: fakeDoc })

  const compactBadgeBtn = { id: 'compact-badge', matches: sel => sel === ':focus-visible' }
  const firstPodBtn = {
    id: 'pod-btn-1',
    focusCalls: 0,
    focus() { this.focusCalls += 1; fakeDoc.activeElement = this },
  }
  const lastPodBtn = {
    id: 'pod-btn-2',
    focusCalls: 0,
    focus() { this.focusCalls += 1; fakeDoc.activeElement = this },
  }
  let currentTree = null
  const topBtn = {
    id: 'top-btn',
    focusCalls: 0,
    focus() {
      this.focusCalls += 1
      fakeDoc.activeElement = this
      currentTree?.props?.onFocus?.({ target: topBtn })
    },
    matches: sel => sel === ':focus-visible',
  }
  let compactBadgeMounted = true
  const fakePodsEl = {
    inert: false,
    querySelectorAll: () => [firstPodBtn, lastPodBtn],
    contains: node => node === firstPodBtn || node === lastPodBtn,
  }
  const fakeIslandEl = {
    contains: node => node === topBtn || node === firstPodBtn || node === lastPodBtn || (compactBadgeMounted && node === compactBadgeBtn),
    querySelector: sel => (sel.includes('.bt-goal-pod') ? fakePodsEl : sel.includes('.bt-island-top') ? topBtn : null),
    getAnimations: () => [],
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    style: {},
    dataset: {},
  }
  const makeProps = (open = false) => ({
    hoverReveal: true,
    pill: h('button', { type: 'button', className: 'bt-pill' }, 'Bot'),
    compactBadge: h('button', { type: 'button', className: 'bt-island-chip' }, '2'),
    pods: [
      { id: 'p1', open, node: h(ui.IslandPod, { label: 'Pod 1', onClick: () => {} }) },
      { id: 'p2', node: h(ui.IslandPod, { label: 'Pod 2', onClick: () => {} }) },
    ],
  })
  const dispatchTab = (shiftKey) => {
    for (const fn of Array.from(docListeners.get('keydown') ?? [])) fn({ key: 'Tab', shiftKey })
  }

  try {
    globalThis.setTimeout = (cb) => { const id = nextTimerId++; timers.set(id, cb); return id }
    globalThis.clearTimeout = (id) => { timers.delete(id) }

    // 1. Mount compact and wire refs.
    let tree = render(ui.DynamicIsland, makeProps(false))
    currentTree = tree
    tree.props.ref.current = fakeIslandEl
    findAll(tree, n => n.props?.className === 'bt-goal-pod')[0].props.ref.current = fakePodsEl
    assert.equal(tree.props['data-compact'], true)

    // 2. Forward Tab onto compactBadge rescues focus to the FIRST pod control (not last).
    dispatchTab(false)
    fakeDoc.activeElement = compactBadgeBtn
    tree.props.onFocus({ target: compactBadgeBtn })
    compactBadgeMounted = false
    fakeDoc.activeElement = fakeDoc.body
    tree = render(ui.DynamicIsland, makeProps(false))
    currentTree = tree
    assert.equal(tree.props['data-compact'], undefined)
    assert.equal(firstPodBtn.focusCalls, 1, 'forward Tab onto compactBadge focuses first pod control')
    assert.equal(lastPodBtn.focusCalls, 0, 'forward Tab must not jump to last pod control')
    assert.equal(fakeDoc.activeElement, firstPodBtn)

    // Collapse back to compact via blur outside.
    fakeDoc.activeElement = fakeDoc.body
    tree.props.onBlur({ relatedTarget: fakeDoc.body })
    for (const cb of Array.from(timers.values())) cb()
    timers.clear()
    compactBadgeMounted = true
    tree = render(ui.DynamicIsland, makeProps(false))
    currentTree = tree
    assert.equal(tree.props['data-compact'], true)

    // 3. Backward Shift+Tab onto compactBadge rescues focus to the LAST pod control.
    dispatchTab(true)
    fakeDoc.activeElement = compactBadgeBtn
    tree.props.onFocus({ target: compactBadgeBtn })
    compactBadgeMounted = false
    fakeDoc.activeElement = fakeDoc.body
    tree = render(ui.DynamicIsland, makeProps(false))
    currentTree = tree
    assert.equal(tree.props['data-compact'], undefined)
    assert.equal(lastPodBtn.focusCalls, 1, 'Shift+Tab onto compactBadge focuses last pod control')
    assert.equal(fakeDoc.activeElement, lastPodBtn)

    // Collapse back to compact via blur outside.
    fakeDoc.activeElement = fakeDoc.body
    tree.props.onBlur({ relatedTarget: fakeDoc.body })
    for (const cb of Array.from(timers.values())) cb()
    timers.clear()
    compactBadgeMounted = true
    tree = render(ui.DynamicIsland, makeProps(false))
    currentTree = tree
    assert.equal(tree.props['data-compact'], true)

    // 4. Hover -> mouse-click pod to open (anyOpen=true, focused=false) -> pointer leaves
    //    (hovered=false while anyOpen=true) -> pod closes via Enter/Space (anyOpen flips false)
    //    -> compact transitions false -> true and rescues focus to top pill trigger.
    tree.props.onMouseEnter()
    tree = render(ui.DynamicIsland, makeProps(true))
    currentTree = tree
    tree.props.onFocus({ target: { matches: () => false } })
    fakeDoc.activeElement = firstPodBtn
    tree.props.onMouseLeave()
    for (const cb of Array.from(timers.values())) cb()
    timers.clear()
    tree = render(ui.DynamicIsland, makeProps(true))
    currentTree = tree
    assert.equal(tree.props['data-compact'], undefined, 'island stays open while pod panel is open')
    assert.equal(topBtn.focusCalls, 0, 'pointer leave skips focus restore while pod is open')

    // Now pod closes via keyboard Enter/Space (not Escape).
    tree = render(ui.DynamicIsland, makeProps(false))
    currentTree = tree
    assert.equal(tree.props['data-compact'], true, 'closing pod collapses hoverReveal back to compact')
    assert.equal(topBtn.focusCalls, 1, 'compact transition rescues focus from collapsing pod to top pill trigger')
    assert.equal(fakeDoc.activeElement, topBtn)
  } finally {
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('useIslandLiveRegion preserves throttle window when the last polite entry clears and another reports quickly', () => {
  const prevNow = Date.now
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  let now = 30_000
  const timers = new Map()
  let nextTimerId = 1
  const { ui, h, render } = loadUi()
  const pill = h('button', { type: 'button', className: 'bt-pill' }, 'Bot')

  try {
    Date.now = () => now
    globalThis.setTimeout = (cb, ms) => {
      const id = nextTimerId++
      timers.set(id, { cb, ms })
      return id
    }
    globalThis.clearTimeout = (id) => { timers.delete(id) }

    // 1. Pod A reports at t=0 -> announces immediately.
    const propsA = {
      pill,
      pods: [{ id: 'a', node: h(ui.IslandPod, { label: 'Status A', live: 'polite', livePriority: 1 }) }],
    }
    render(ui.DynamicIsland, propsA)
    let tree = render(ui.DynamicIsland, propsA)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Status A')

    // 2. Pod A unmounts at t=100ms -> live text clears, but lastAt is preserved.
    now += 100
    const propsEmpty = { pill, pods: [] }
    render(ui.DynamicIsland, propsEmpty)
    tree = render(ui.DynamicIsland, propsEmpty)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), '')

    // 3. Pod B reports at t=150ms -> must respect remaining 850ms throttle window instead of firing immediately.
    now += 50
    const propsB = {
      pill,
      pods: [{ id: 'b', node: h(ui.IslandPod, { label: 'Status B', live: 'polite', livePriority: 1 }) }],
    }
    render(ui.DynamicIsland, propsB)
    tree = render(ui.DynamicIsland, propsB)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), '',
      'rapid re-report after clearing last polite entry must not bypass POLITE_THROTTLE_MS')
    assert.equal(timers.size, 1, 'remaining throttle timer armed')
    const [entry] = [...timers.values()]
    assert.equal(entry.ms, 850, 'timer waits for remaining 850ms of the 1000ms throttle window')

    // 4. Once throttle window elapses, Pod B announces.
    now += entry.ms
    timers.clear()
    entry.cb()
    tree = render(ui.DynamicIsland, propsB)
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Status B')
  } finally {
    Date.now = prevNow
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('useIslandLiveRegion respects POLITE_THROTTLE_MS when clearing the displayed polite entry while another polite entry is queued', () => {
  const prevNow = Date.now
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  let now = 40_000
  const timers = new Map()
  let nextTimerId = 1
  const { ui, h, render } = loadUi()
  const Host = ({ showA, showB }) => h(ui.IslandLiveProvider, null,
    h('div', null, showA ? h(ui.IslandPod, { label: 'A', live: 'polite', livePriority: 1 }) : null),
    h('div', null, showB ? h(ui.IslandPod, { label: 'B', live: 'polite', livePriority: 1 }) : null))

  try {
    Date.now = () => now
    globalThis.setTimeout = (cb, ms) => {
      const id = nextTimerId++
      timers.set(id, { cb, ms })
      return id
    }
    globalThis.clearTimeout = (id) => { timers.delete(id) }

    // 1. T=0: Pod A announces immediately.
    render(Host, { showA: true, showB: false })
    let tree = render(Host, { showA: true, showB: false })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'A')

    // 2. T=50: Pod B reports and is queued behind the 1000ms polite throttle window.
    now += 50
    render(Host, { showA: true, showB: true })
    tree = render(Host, { showA: true, showB: true })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'A')
    assert.equal(timers.size, 1)
    assert.equal([...timers.values()][0].ms, 950)

    // 3. T=60: Pod A unmounts/clears -> stale 'A' clears, Pod B must wait the remaining 940ms.
    now += 10
    render(Host, { showA: false, showB: true })
    tree = render(Host, { showA: false, showB: true })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), '',
      'clearing displayed polite entry must not bypass POLITE_THROTTLE_MS to announce queued entry early')
    assert.equal(timers.size, 1, 'queued polite entry remains scheduled')
    const [entry] = [...timers.values()]
    assert.equal(entry.ms, 940, 'timer waits for remaining 940ms of the 1000ms throttle window')

    // 4. T=1000: Throttle window elapses -> Pod B announces.
    now += entry.ms
    timers.clear()
    entry.cb()
    tree = render(Host, { showA: false, showB: true })
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'B')
  } finally {
    Date.now = prevNow
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('DynamicIsland focus rescue skips tabindex=-1/hidden controls, clears stale pointer-dismiss suppression, and blurs when no top trigger exists', () => {
  const docListeners = new Map()
  const winListeners = new Map()
  const fakeDoc = {
    activeElement: null,
    body: { id: 'body' },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn) },
  }
  const fakeWin = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn) },
  }
  const { ui, h, render } = loadUi({ document: fakeDoc, window: fakeWin })

  const compactBadgeBtn = { id: 'compact-badge', matches: sel => sel === ':focus-visible' }
  const nonTabbableFirst = { id: 'dot-btn', tabIndex: -1, focusCalls: 0, focus() { this.focusCalls += 1; fakeDoc.activeElement = this } }
  const hiddenLast = { id: 'hidden-btn', hidden: true, focusCalls: 0, focus() { this.focusCalls += 1; fakeDoc.activeElement = this } }
  const realPodBtn = {
    id: 'real-pod-btn',
    tabIndex: 0,
    focusCalls: 0,
    blurCalls: 0,
    focus() { this.focusCalls += 1; fakeDoc.activeElement = this },
    blur() { this.blurCalls += 1; fakeDoc.activeElement = fakeDoc.body },
  }
  let currentTree = null
  let hasTopTrigger = true
  const topBtn = {
    id: 'top-btn',
    tabIndex: 0,
    focusCalls: 0,
    focus() {
      this.focusCalls += 1
      fakeDoc.activeElement = this
      currentTree?.props?.onFocus?.({ target: topBtn })
    },
    matches: sel => sel === ':focus-visible',
  }
  let compactBadgeMounted = true
  const queriedSelectors = []
  const fakePodsEl = {
    inert: false,
    querySelectorAll: (sel) => {
      queriedSelectors.push(sel)
      return [nonTabbableFirst, realPodBtn, hiddenLast]
    },
    contains: node => node === nonTabbableFirst || node === realPodBtn || node === hiddenLast,
  }
  const fakeIslandEl = {
    contains: node => (hasTopTrigger && node === topBtn) || fakePodsEl.contains(node) || (compactBadgeMounted && node === compactBadgeBtn),
    querySelector: sel => (sel.includes('.bt-goal-pod') ? fakePodsEl : (hasTopTrigger && sel.includes('.bt-island-top') ? topBtn : null)),
    getAnimations: () => [],
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    style: {},
    dataset: {},
  }
  const makeProps = ({ open = false, onClose = null, pill = h('button', { type: 'button', className: 'bt-pill' }, 'Bot') } = {}) => ({
    hoverReveal: true,
    pill,
    onClose,
    compactBadge: h('button', { type: 'button', className: 'bt-island-chip' }, '2'),
    pods: [{ id: 'p1', open, node: h(ui.IslandPod, { label: 'Pod 1', onClick: () => {} }) }],
  })

  // 1. Focus rescue skips tabindex=-1 and hidden controls on forward Tab.
  let tree = render(ui.DynamicIsland, makeProps())
  currentTree = tree
  tree.props.ref.current = fakeIslandEl
  findAll(tree, n => n.props?.className === 'bt-goal-pod')[0].props.ref.current = fakePodsEl
  for (const fn of Array.from(docListeners.get('keydown') ?? [])) fn({ key: 'Tab', shiftKey: false })
  fakeDoc.activeElement = compactBadgeBtn
  tree.props.onFocus({ target: compactBadgeBtn })
  compactBadgeMounted = false
  fakeDoc.activeElement = fakeDoc.body
  tree = render(ui.DynamicIsland, makeProps())
  currentTree = tree
  assert.ok(queriedSelectors[0].includes('button:not([disabled]):not([tabindex="-1"]):not([hidden])'), 'FOCUSABLE_SEL excludes tabindex=-1 and hidden')
  assert.equal(nonTabbableFirst.focusCalls, 0, 'focus rescue skips tabindex=-1 control')
  assert.equal(hiddenLast.focusCalls, 0, 'focus rescue skips hidden control')
  assert.equal(realPodBtn.focusCalls, 1, 'focus rescue lands on tabbable pod trigger')
  assert.equal(fakeDoc.activeElement, realPodBtn)

  // 2. Pointer dismiss while open with deferred/no-op onClose must NOT leave skipCompactFocusRestore armed.
  const deferredProps = makeProps({ open: true, onClose: () => {} })
  tree = render(ui.DynamicIsland, deferredProps)
  currentTree = tree
  fakeDoc.activeElement = realPodBtn
  for (const fn of Array.from(docListeners.get('pointerdown') ?? [])) fn({ target: { id: 'outside' } })
  tree = render(ui.DynamicIsland, deferredProps)
  currentTree = tree
  assert.equal(tree.props['data-compact'], undefined, 'deferred onClose keeps island expanded')
  // Later keyboard close collapses compact false -> true and must still restore focus to top trigger.
  for (const fn of Array.from(docListeners.get('keydown') ?? [])) fn({ key: 'Enter', shiftKey: false })
  tree = render(ui.DynamicIsland, makeProps({ open: false, onClose: () => {} }))
  currentTree = tree
  assert.equal(tree.props['data-compact'], true)
  assert.equal(topBtn.focusCalls, 1, 'keyboard collapse after deferred pointer dismiss still restores focus to top trigger')

  // 3. When no top trigger exists, Escape collapse blurs activeElement inside pods instead of leaving it inside inert podsEl.
  hasTopTrigger = false
  tree = render(ui.DynamicIsland, makeProps({ open: false, pill: null }))
  currentTree = tree
  tree.props.onMouseEnter()
  tree = render(ui.DynamicIsland, makeProps({ open: false, pill: null }))
  currentTree = tree
  fakeDoc.activeElement = realPodBtn
  for (const fn of [...(winListeners.get('keydown') ?? []), ...(docListeners.get('keydown') ?? [])]) {
    fn({ key: 'Escape', defaultPrevented: false, isComposing: false, preventDefault() {}, stopPropagation() {} })
  }
  tree = render(ui.DynamicIsland, makeProps({ open: false, pill: null }))
  currentTree = tree
  assert.equal(tree.props['data-compact'], true)
  assert.equal(realPodBtn.blurCalls, 1, 'restoreFocusFromPods explicitly blurs pod control when no top trigger exists')
  assert.equal(fakeDoc.activeElement, fakeDoc.body)
})

test('DynamicIsland pointer-dismiss defers focus containment blur only when activeElement remains trapped inside compact podsEl', () => {
  const docListeners = new Map()
  const winListeners = new Map()
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextTimerId = 1
  const fakeDoc = {
    activeElement: null,
    body: { id: 'body' },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn) },
  }
  const fakeWin = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn) },
  }
  const { ui, h, render } = loadUi({ document: fakeDoc, window: fakeWin })

  const podBtn = {
    id: 'pod-btn',
    tabIndex: 0,
    blurCalls: 0,
    blur() { this.blurCalls += 1; fakeDoc.activeElement = fakeDoc.body },
    matches: sel => sel === ':focus-visible',
  }
  const topBtn = {
    id: 'top-btn',
    tabIndex: 0,
    focusCalls: 0,
    focus() { this.focusCalls += 1; fakeDoc.activeElement = this },
    matches: sel => sel === ':focus-visible',
  }
  const outsideInput = { id: 'outside-input', blurCalls: 0, blur() { this.blurCalls += 1 } }
  const fakePodsEl = {
    inert: false,
    contains: node => node === podBtn,
  }
  const fakeIslandEl = {
    contains: node => node === topBtn || fakePodsEl.contains(node),
    querySelector: sel => (sel.includes('.bt-goal-pod') ? fakePodsEl : (sel.includes('.bt-island-top') ? topBtn : null)),
    getAnimations: () => [],
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    style: {},
    dataset: {},
  }
  const props = {
    pill: h('button', { type: 'button', className: 'bt-pill' }, 'Bot'),
    pods: [{ id: 'p1', node: h('div', null, 'pod') }],
    hoverReveal: true,
    onClose: () => {},
  }

  globalThis.setTimeout = (fn) => {
    const id = nextTimerId++
    timers.set(id, fn)
    return id
  }
  globalThis.clearTimeout = (id) => { timers.delete(id) }
  try {
    let tree = render(ui.DynamicIsland, props)
    tree.props.ref.current = fakeIslandEl
    const podsNode = findAll(tree, n => n.props?.className === 'bt-goal-pod')[0]
    podsNode.props.ref.current = fakePodsEl

    // 1. Expand via keyboard focus, focus inside podsEl, then trigger outside pointerdown
    //    whose handler cancels browser focus transfer (activeElement stays on podBtn).
    tree.props.onFocus({ target: topBtn })
    tree = render(ui.DynamicIsland, props)
    assert.equal(tree.props['data-compact'], undefined)
    fakeDoc.activeElement = podBtn
    for (const fn of Array.from(docListeners.get('pointerdown') ?? [])) fn({ target: { id: 'outside-prevent-default' } })
    tree = render(ui.DynamicIsland, props)
    assert.equal(tree.props['data-compact'], true, 'outside pointerdown collapses island to compact')
    assert.equal(topBtn.focusCalls, 0, 'pointer-dismiss must not synchronously yank focus to top trigger')
    assert.equal(podBtn.blurCalls, 0, 'pointer-dismiss must not synchronously blur during capture-phase pointerdown')
    assert.equal(timers.size, 1, 'schedules deferred post-click focus containment check')

    // Once the post-click tick runs and activeElement is still inside inert podsEl, blur it.
    for (const cb of Array.from(timers.values())) cb()
    timers.clear()
    assert.equal(podBtn.blurCalls, 1, 'deferred check blurs activeElement still trapped inside hidden/inert podsEl')
    assert.equal(fakeDoc.activeElement, fakeDoc.body)

    // 2. Normal click onto an outside focusable input: browser moves focus to outsideInput
    //    before the post-click check runs -> deferred check must be a no-op.
    tree.props.onFocus({ target: topBtn })
    tree = render(ui.DynamicIsland, props)
    fakeDoc.activeElement = podBtn
    for (const fn of Array.from(docListeners.get('pointerdown') ?? [])) fn({ target: outsideInput })
    tree = render(ui.DynamicIsland, props)
    assert.equal(tree.props['data-compact'], true)
    fakeDoc.activeElement = outsideInput
    for (const cb of Array.from(timers.values())) cb()
    timers.clear()
    assert.equal(podBtn.blurCalls, 1, 'does not blur podBtn when focus already moved to outside input')
    assert.equal(outsideInput.blurCalls, 0, 'does not disturb focus on outside input')
    assert.equal(fakeDoc.activeElement, outsideInput)
  } finally {
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('useIslandLiveRegion.report() with empty text clears displayed polite token even when another announced polite token exists', () => {
  const { ui, h, render } = loadUi()
  let liveChannel = null
  function Harness() {
    const live = ui.useIslandLiveRegion()
    liveChannel = live.channel
    return h(ui.IslandLiveNodes, { polite: live.polite, assertive: live.assertive })
  }

  const tokenA = Symbol('polite-a')
  const tokenB = Symbol('polite-b')
  const prevNow = Date.now
  let now = 50_000
  Date.now = () => now
  try {
    let tree = render(Harness, {})
    liveChannel.report(tokenB, 'polite', 'Message B', 1)
    tree = render(Harness, {})
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Message B')

    now += 1500
    liveChannel.report(tokenA, 'polite', 'Message A', 2)
    tree = render(Harness, {})
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Message A')

    // Calling report(tokenA, 'polite', '') must delegate to clear(tokenA) and clear the displayed polite text.
    liveChannel.report(tokenA, 'polite', '', 2)
    tree = render(Harness, {})
    assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), '',
      'reporting empty text clears displayed polite token instead of leaving stale Message A')
  } finally {
    Date.now = prevNow
  }
})

test('DynamicIsland skips own IslandLiveProvider/useIslandLiveRegion when parent IslandLiveContext is provided', () => {
  const { ui, h, render } = loadUi()
  let hostMounts = 0
  const Hosted = ({ showPod }) => {
    hostMounts += 1
    return h(ui.IslandLiveProvider, null,
      h(ui.DynamicIsland, {
        pill: h('button', { type: 'button', className: 'bt-pill' }, 'Bot'),
        pods: showPod ? [{ id: 'p1', node: h(ui.IslandPod, { label: 'Running', live: 'polite' }) }] : [],
      }))
  }

  let tree = render(Hosted, { showPod: false })
  assert.equal(hostMounts, 1)
  assert.equal(findAll(tree, n => n.props?.['data-bt-island-live']).length, 2,
    'only the outer IslandLiveProvider mounts live-region nodes')

  render(Hosted, { showPod: true })
  tree = render(Hosted, { showPod: true })
  assert.equal(findAll(tree, n => n.props?.['data-bt-island-live']).length, 2,
    'no duplicate live-region nodes when pod mounts')
  assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Running',
    'pod announcement still routes to outer IslandLiveProvider')

  // Standalone DynamicIsland (no outer IslandLiveProvider) mounts its own IslandLiveProvider.
  const Standalone = () => h(ui.DynamicIsland, {
    pill: h('button', { type: 'button', className: 'bt-pill' }, 'Bot'),
    pods: [{ id: 'p1', node: h(ui.IslandPod, { label: 'Standalone status', live: 'polite' }) }],
  })
  render(Standalone, {})
  const standaloneTree = render(Standalone, {})
  assert.equal(findAll(standaloneTree, n => n.props?.['data-bt-island-live']).length, 2)
  assert.equal(textOf(findAll(standaloneTree, n => n.props?.['data-bt-island-live'] === 'polite')[0]), 'Standalone status')
})

test('useIslandLiveRegion clearing a high-priority assertive entry does not re-announce an already-announced lower-priority assertive entry', () => {
  const { ui, h, render } = loadUi()
  let liveChannel = null
  function Harness() {
    const live = ui.useIslandLiveRegion()
    liveChannel = live.channel
    return h(ui.IslandLiveNodes, { polite: live.polite, assertive: live.assertive })
  }

  const lowToken = Symbol('assertive-low')
  const highToken = Symbol('assertive-high')
  let tree = render(Harness, {})
  liveChannel.report(lowToken, 'assertive', 'Goal blocked', 3)
  tree = render(Harness, {})
  assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'assertive')[0]), 'Goal blocked')

  liveChannel.report(highToken, 'assertive', 'Connection lost', 4)
  tree = render(Harness, {})
  assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'assertive')[0]), 'Connection lost')

  // Clearing the higher-priority assertive alert must clear the alert region instead of re-announcing 'Goal blocked'.
  liveChannel.clear(highToken)
  tree = render(Harness, {})
  assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'assertive')[0]), '',
    'clearing high-priority assertive entry does not replay already-announced lower-priority alert')

  // Updating the remaining lower-priority assertive entry still announces the new alert text.
  liveChannel.report(lowToken, 'assertive', 'Goal needs input', 3)
  tree = render(Harness, {})
  assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'assertive')[0]), 'Goal needs input')

  // Downgrading an assertive entry to polite also clears without replaying historical assertive alerts.
  liveChannel.report(highToken, 'assertive', 'Offline', 4)
  tree = render(Harness, {})
  assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'assertive')[0]), 'Offline')
  liveChannel.report(highToken, 'polite', 'Reconnecting', 4)
  tree = render(Harness, {})
  assert.equal(textOf(findAll(tree, n => n.props?.['data-bt-island-live'] === 'assertive')[0]), '',
    'downgrading high-priority assertive entry to polite does not replay already-announced lower-priority alert')
})


