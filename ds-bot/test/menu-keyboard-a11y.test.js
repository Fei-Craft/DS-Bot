import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

const code = await loadClientBundle(`
  export { MENU_ITEM_SELECTOR, focusFirstMenuItem, restoreFocus, stepMenuFocus } from './src/client/motion.js'
  export { useModalFocusTrap } from './src/client/overlay-hooks.js'
  export { PopoverMenu, handleMenuTab, useAnchoredMenu, useInlineMenu } from './src/client/ui/popover.js'
  export { ContextMenu } from './src/client/context-menu.js'
  export { ImportMenu } from './src/client/cookie-import-ui.js'
`)

function makeFakeElement({
  tagName = 'BUTTON',
  role = null,
  disabled = false,
  ariaDisabled = null,
  ariaChecked = null,
  isConnected = true,
  closestMatch = false,
  doc,
  children = [],
} = {}) {
  const el = {
    tagName: tagName.toUpperCase(),
    role,
    disabled,
    isConnected,
    children,
    focused: 0,
    lastFocusOpts: undefined,
    focus(opts) {
      this.focused += 1
      this.lastFocusOpts = opts
      if (doc) doc.activeElement = this
    },
    getBoundingClientRect() {
      return { left: 100, right: 220, top: 40, bottom: 72, width: 120, height: 32 }
    },
    contains(target) {
      if (!target) return false
      if (target === this) return true
      return this.children.some(child => child.contains?.(target) || child === target)
    },
    closest(selector) {
      if (closestMatch && selector === '.bt-menu') return this
      return null
    },
    querySelectorAll(selector) {
      const out = []
      const walk = (node) => {
        for (const child of node.children ?? []) {
          if (matchesMenuItem(child, selector)) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    },
    addEventListener() {},
    removeEventListener() {},
  }
  el.getAttribute = name => (name === 'role' ? el.role : name === 'aria-disabled' ? ariaDisabled : name === 'aria-checked' ? ariaChecked : null)
  return el
}

function matchesMenuItem(el, selector) {
  if (!selector) return false
  if (selector.includes('input') && !selector.includes('button')) {
    return (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && !el.disabled
  }
  if (selector.includes('button,input')) {
    return ['BUTTON', 'INPUT', 'TEXTAREA', 'A'].includes(el.tagName) && !el.disabled
  }
  const role = el.role ?? ''
  if (el.tagName === 'BUTTON' && role.startsWith('menuitem') && !el.disabled) return true
  if (el.tagName === 'A' && role.startsWith('menuitem') && el.getAttribute('aria-disabled') !== 'true') return true
  if (selector.includes('switch') && el.tagName === 'BUTTON' && role === 'switch' && !el.disabled) return true
  return false
}

function makeKeyEvent(key, extra = {}) {
  let prevented = false
  let stopped = false
  return {
    key,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    defaultPrevented: false,
    ...extra,
    preventDefault() { prevented = true; this.defaultPrevented = true },
    stopPropagation() { stopped = true },
    get prevented() { return prevented },
    get stopped() { return stopped },
  }
}

function loadHarness() {
  const fake = makeStatefulReact()
  const winListeners = new Map()
  const docListeners = new Map()
  const addListener = (map, type, fn, capture) => {
    if (!map.has(type)) map.set(type, [])
    map.get(type).push({ fn, capture: Boolean(capture) })
  }
  const removeListener = (map, type, fn, capture) => {
    const list = map.get(type)
    if (!list) return
    const idx = list.findIndex(item => item.fn === fn && item.capture === Boolean(capture))
    if (idx !== -1) list.splice(idx, 1)
  }
  const dispatch = (map, type, event, capture) => {
    const list = [...(map.get(type) ?? [])]
    for (const item of list) {
      if (capture !== undefined && item.capture !== capture) continue
      item.fn(event)
    }
  }
  const dispatchDom = (type, event) => {
    dispatch(winListeners, type, event, true)
    if (event.stopped) return
    dispatch(docListeners, type, event, true)
    if (event.stopped) return
    dispatch(docListeners, type, event, false)
    if (event.stopped) return
    dispatch(winListeners, type, event, false)
  }
  class FakeElement {}
  const doc = {
    activeElement: null,
    body: {},
    scrollingElement: null,
    addEventListener: (t, fn, c) => addListener(docListeners, t, fn, c),
    removeEventListener: (t, fn, c) => removeListener(docListeners, t, fn, c),
    dispatch: (t, ev) => dispatch(docListeners, t, ev),
  }
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (t, fn, c) => addListener(winListeners, t, fn, c),
    removeEventListener: (t, fn, c) => removeListener(winListeners, t, fn, c),
    dispatch: (t, ev) => dispatch(winListeners, t, ev),
  }
  const mod = { exports: {} }
  const ReactDOM = { createPortal: node => node }
  const fn = new Function(
    'module', 'exports', 'require', 'document', 'window', 'Element', 'requestAnimationFrame', 'cancelAnimationFrame',
    code,
  )
  fn(
    mod,
    mod.exports,
    id => (id === 'react-dom' ? ReactDOM : id === '@deepseek-ai/dsh-client-ui-primitives' ? {} : fake.React),
    doc,
    win,
    FakeElement,
    cb => { cb(); return 1 },
    () => {},
  )
  const render = (Component, props, ...children) => fake.render(fake.React.createElement(Component, props, ...children))
  return { exports: mod.exports, fake, h: fake.React.createElement, render, doc, win, dispatchDom }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

test('stepMenuFocus steps into open menu on ArrowDown, ArrowUp, Home, and End when trigger is omitted', () => {
  const { exports: { stepMenuFocus }, doc } = loadHarness()
  const outside = makeFakeElement({ tagName: 'BUTTON', doc })
  const first = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const disabled = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', disabled: true, doc })
  const second = makeFakeElement({ tagName: 'BUTTON', role: 'menuitemradio', doc })
  const third = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const menu = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: [first, disabled, second, third] })

  // Outside focus with omitted trigger: ArrowDown focuses first item.
  doc.activeElement = outside
  const down = makeKeyEvent('ArrowDown')
  assert.equal(stepMenuFocus(menu, down), true)
  assert.equal(down.prevented, true)
  assert.equal(doc.activeElement, first)

  // ArrowDown steps over disabled item to menuitemradio.
  assert.equal(stepMenuFocus(menu, makeKeyEvent('ArrowDown')), true)
  assert.equal(doc.activeElement, second)

  // Outside focus with omitted trigger: ArrowUp focuses last item.
  doc.activeElement = outside
  assert.equal(stepMenuFocus(menu, makeKeyEvent('ArrowUp')), true)
  assert.equal(doc.activeElement, third)

  // Outside focus with omitted trigger: Home focuses first, End focuses last.
  doc.activeElement = outside
  assert.equal(stepMenuFocus(menu, makeKeyEvent('Home')), true)
  assert.equal(doc.activeElement, first)
  doc.activeElement = outside
  assert.equal(stepMenuFocus(menu, makeKeyEvent('End')), true)
  assert.equal(doc.activeElement, third)

  // When an explicit trigger IS passed and focus is elsewhere (e.g. a search input), stepMenuFocus returns false.
  const trigger = makeFakeElement({ tagName: 'BUTTON', doc })
  doc.activeElement = outside
  assert.equal(stepMenuFocus(menu, makeKeyEvent('ArrowDown'), trigger), false)
  assert.equal(doc.activeElement, outside)

  // When focus is on the explicit trigger, ArrowDown steps into the first item.
  doc.activeElement = trigger
  assert.equal(stepMenuFocus(menu, makeKeyEvent('ArrowDown'), trigger), true)
  assert.equal(doc.activeElement, first)
})

test('useAnchoredMenu moves initial focus on open, preserves search input focus, handles Tab, and restores trigger focus on Escape', () => {
  const { exports: { useAnchoredMenu }, render, doc, win } = loadHarness()
  const triggerEl = makeFakeElement({ tagName: 'BUTTON', doc })
  const firstItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const secondItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const menuEl = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: [firstItem, secondItem] })

  const dismissed = []
  let api
  function Host() {
    api = useAnchoredMenu(200, 'right', reason => dismissed.push(reason))
    api.button.current = triggerEl
    api.menu.current = api.isOpen ? menuEl : null
    return null
  }

  doc.activeElement = triggerEl
  render(Host, {})
  assert.equal(api.isOpen, false)

  // Open menu: first render sets anchor -> layout computes place -> next render is open and focuses first item.
  api.open()
  render(Host, {})
  render(Host, {})
  assert.equal(api.isOpen, true)
  assert.equal(doc.activeElement, firstItem)
  assert.deepEqual(firstItem.lastFocusOpts, { preventScroll: true })

  // Pressing Tab from a menu item restores trigger focus without preventDefault and dismisses with 'tab'.
  const tabEv = makeKeyEvent('Tab')
  win.dispatch('keydown', tabEv)
  render(Host, {})
  assert.equal(api.isOpen, false)
  assert.equal(tabEv.prevented, false)
  assert.equal(doc.activeElement, triggerEl)
  assert.deepEqual(dismissed, ['tab'])

  // Reopen and press Escape: closes and restores trigger focus.
  api.open()
  render(Host, {})
  render(Host, {})
  assert.equal(api.isOpen, true)
  const escEv = makeKeyEvent('Escape')
  win.dispatch('keydown', escEv)
  render(Host, {})
  assert.equal(api.isOpen, false)
  assert.equal(doc.activeElement, triggerEl)
  assert.deepEqual(dismissed, ['tab', 'escape'])
})

test('useAnchoredMenu preserves embedded search input focus on open and lets Tab move from search input into menu items', () => {
  const { exports: { useAnchoredMenu }, render, doc, win } = loadHarness()
  const triggerEl = makeFakeElement({ tagName: 'BUTTON', doc })
  const searchInput = makeFakeElement({ tagName: 'INPUT', doc })
  const firstItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitemradio', doc })
  const menuEl = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: [searchInput, firstItem] })

  const dismissed = []
  let api
  function SearchHost() {
    api = useAnchoredMenu(240, 'right', reason => dismissed.push(reason))
    api.button.current = triggerEl
    if (api.isOpen) {
      api.menu.current = menuEl
      // Simulate autoFocus / caller useLayoutEffect focusing the search input before useEffect runs.
      if (doc.activeElement === triggerEl) searchInput.focus({ preventScroll: true })
    } else {
      api.menu.current = null
    }
    return null
  }

  doc.activeElement = triggerEl
  render(SearchHost, {})
  api.open()
  render(SearchHost, {})
  render(SearchHost, {})
  assert.equal(api.isOpen, true)
  assert.equal(doc.activeElement, searchInput, 'opening must not steal focus from embedded search input')

  // Forward Tab from search input moves focus to first enabled menu item and keeps menu open.
  const tabForward = makeKeyEvent('Tab')
  win.dispatch('keydown', tabForward)
  render(SearchHost, {})
  assert.equal(api.isOpen, true)
  assert.equal(tabForward.prevented, true)
  assert.equal(doc.activeElement, firstItem)

  // Shift+Tab from search input closes the menu and restores trigger focus.
  searchInput.focus()
  const shiftTab = makeKeyEvent('Tab', { shiftKey: true })
  win.dispatch('keydown', shiftTab)
  render(SearchHost, {})
  assert.equal(api.isOpen, false)
  assert.equal(shiftTab.prevented, false)
  assert.equal(doc.activeElement, triggerEl)
  assert.deepEqual(dismissed, ['tab'])
})

test('useInlineMenu moves initial focus on open and closes on Tab and Escape with trigger focus restoration', () => {
  const { exports: { useInlineMenu }, render, doc, win } = loadHarness()
  const triggerEl = makeFakeElement({ tagName: 'BUTTON', doc })
  const firstItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const menuEl = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: [firstItem] })

  let api
  function InlineHost() {
    api = useInlineMenu()
    api.button.current = triggerEl
    api.menu.current = api.isOpen ? menuEl : null
    return null
  }

  doc.activeElement = triggerEl
  render(InlineHost, {})
  api.open()
  render(InlineHost, {})
  assert.equal(api.isOpen, true)
  assert.equal(doc.activeElement, firstItem)

  const tabEv = makeKeyEvent('Tab')
  win.dispatch('keydown', tabEv)
  render(InlineHost, {})
  assert.equal(api.isOpen, false)
  assert.equal(tabEv.prevented, false)
  assert.equal(doc.activeElement, triggerEl)

  api.open()
  render(InlineHost, {})
  assert.equal(api.isOpen, true)
  win.dispatch('keydown', makeKeyEvent('Escape'))
  render(InlineHost, {})
  assert.equal(api.isOpen, false)
  assert.equal(doc.activeElement, triggerEl)
})

test('ContextMenu moves initial focus, closes on Tab and Escape restoring connected trigger focus, and guards disconnected triggers', () => {
  const { exports: { ContextMenu }, render, doc, win } = loadHarness()
  const bot = { id: 'b1', name: 'Writer', createdAt: 1 }
  const roster = { bots: [bot], rooms: [], byId: { b1: bot }, roomsById: {}, mainBotIds: [], sections: [] }
  const triggerEl = makeFakeElement({ tagName: 'BUTTON', doc })
  const firstItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const menuDom = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: [firstItem] })

  let closed = 0
  const actions = { closeMenu() { closed += 1 }, reportError() {}, setFlags() {}, markUnread() {} }
  const useWork = selector => selector({ waiting: {} })

  doc.activeElement = triggerEl
  // Render ContextMenu with leaving=true first so we can attach the simulated DOM ref, then transition to leaving=false
  // (which triggers the open effect and moves initial focus to the first enabled item).
  const tree = render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10, trigger: triggerEl }, roster, actions, useWork, leaving: true })
  const menuNode = findAll(tree, n => n.props?.role === 'menu')[0]
  assert.ok(menuNode?.props?.ref)
  menuNode.props.ref.current = menuDom
  render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10, trigger: triggerEl }, roster, actions, useWork, leaving: false })
  assert.equal(doc.activeElement, firstItem, 'ContextMenu moves initial focus to first enabled item on open')
  assert.deepEqual(firstItem.lastFocusOpts, { preventScroll: true })

  // Escape closes, marks menu inert synchronously, and restores connected trigger focus.
  win.dispatch('keydown', makeKeyEvent('Escape'))
  assert.equal(closed, 1)
  assert.equal(menuDom.inert, true)
  assert.equal(doc.activeElement, triggerEl)

  // Reopen (clears inert) and test Tab dismissal.
  render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10, trigger: triggerEl }, roster, actions, useWork, leaving: true })
  render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10, trigger: triggerEl }, roster, actions, useWork, leaving: false })
  assert.equal(menuDom.inert, false)

  // Tab closes, marks menu inert synchronously, and restores connected trigger focus without preventDefault.
  doc.activeElement = firstItem
  const tabEv = makeKeyEvent('Tab')
  win.dispatch('keydown', tabEv)
  assert.equal(closed, 2)
  assert.equal(tabEv.prevented, false)
  assert.equal(menuDom.inert, true)
  assert.equal(doc.activeElement, triggerEl)

  // Disconnected trigger does not receive focus on Escape.
  triggerEl.isConnected = false
  const prevFocusCount = triggerEl.focused
  doc.activeElement = firstItem
  win.dispatch('keydown', makeKeyEvent('Escape'))
  assert.equal(closed, 3)
  assert.equal(triggerEl.focused, prevFocusCount)
})

test('SectionMenu renders color-dot buttons as menuitemradio in a labeled group and Arrow keys step through all color choices', () => {
  const { exports: { ContextMenu, stepMenuFocus }, render, doc } = loadHarness()
  const sec = { id: 's1', name: 'Work', color: 'green' }
  const roster = { bots: [], rooms: [], byId: {}, roomsById: {}, mainBotIds: [], sections: [sec] }
  const actions = { closeMenu() {}, reportError() {}, saveSection() {}, beginSectionRename() {}, openNewChat() {}, reorderSections() {}, deleteSection() {} }
  const useWork = selector => selector({ waiting: {} })

  const tree = render(ContextMenu, { menu: { kind: 'section', id: 's1', x: 10, y: 10 }, roster, actions, useWork })
  const heading = findAll(tree, n => n.props?.className === 'bt-menu-sub-head')[0]
  const colorGroup = findAll(tree, n => n.props?.className === 'bt-menu-colors')[0]
  assert.ok(heading?.props?.id, 'Section color heading has an id')
  assert.equal(colorGroup?.props?.role, 'group')
  assert.equal(colorGroup?.props?.['aria-labelledby'], heading.props.id)

  const colorButtons = findAll(colorGroup, n => n.type === 'button')
  assert.equal(colorButtons.length, 6) // None + 5 SECTION_COLORS
  for (const btn of colorButtons) {
    assert.equal(btn.props.role, 'menuitemradio')
    assert.equal('aria-pressed' in btn.props, false, 'aria-pressed replaced by aria-checked')
    assert.equal(typeof btn.props['aria-checked'], 'boolean')
  }
  const checkedButtons = colorButtons.filter(btn => btn.props['aria-checked'] === true)
  assert.equal(checkedButtons.length, 1)
  assert.equal(checkedButtons[0].props['aria-label'], 'Green')

  // Simulate DOM tree matching SectionMenu items (regular menuitems + color menuitemradios) and verify stepMenuFocus visits every color dot.
  const allButtons = findAll(tree, n => n.type === 'button')
  const domItems = allButtons.map(btn => makeFakeElement({ tagName: 'BUTTON', role: btn.props.role, ariaChecked: String(btn.props['aria-checked']), doc }))
  const menuDom = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: domItems })

  doc.activeElement = domItems[0]
  const visited = [domItems[0]]
  for (let i = 1; i < domItems.length; i += 1) {
    assert.equal(stepMenuFocus(menuDom, makeKeyEvent('ArrowDown')), true)
    visited.push(doc.activeElement)
  }
  assert.equal(visited.length, allButtons.length)
  assert.equal(visited.filter(el => el.role === 'menuitemradio').length, 6, 'ArrowDown visits all 6 color-dot menuitemradio buttons')
})

test('useAnchoredMenu Tab listener runs in bubble phase so document capture focus traps (like SettingsTour) take precedence', () => {
  const { exports: { useAnchoredMenu }, render, doc, dispatchDom } = loadHarness()
  const triggerEl = makeFakeElement({ tagName: 'BUTTON', doc })
  const firstItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitemradio', doc })
  const secondItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitemradio', doc })
  const menuEl = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: [firstItem, secondItem] })

  const dismissed = []
  let api
  function Host() {
    api = useAnchoredMenu(200, 'right', reason => dismissed.push(reason))
    api.button.current = triggerEl
    api.menu.current = api.isOpen ? menuEl : null
    return null
  }

  // Register a document capture-phase Tab focus trap (matching SettingsTour).
  doc.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return
    event.preventDefault()
    event.stopPropagation()
    secondItem.focus({ preventScroll: true })
  }, true)

  doc.activeElement = triggerEl
  render(Host, {})
  api.open()
  render(Host, {})
  render(Host, {})
  assert.equal(api.isOpen, true)
  assert.equal(doc.activeElement, firstItem)

  // Tab dispatched through real DOM phases: document capture trap runs before window bubble, keeping menu open.
  const tabEv = makeKeyEvent('Tab')
  dispatchDom('keydown', tabEv)
  render(Host, {})
  assert.equal(api.isOpen, true, 'menu must stay open when a document capture focus trap handles Tab')
  assert.equal(doc.activeElement, secondItem)
  assert.deepEqual(dismissed, [])
})

test('useAnchoredMenu and ContextMenu do not pull focus back to trigger on Tab when focus is already outside menu and trigger', () => {
  const { exports: { useAnchoredMenu, ContextMenu }, render, doc, win } = loadHarness()
  const triggerEl = makeFakeElement({ tagName: 'BUTTON', doc })
  const outsideInput = makeFakeElement({ tagName: 'INPUT', doc })
  const firstItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const menuEl = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: [firstItem] })

  const dismissed = []
  let api
  function Host() {
    api = useAnchoredMenu(200, 'right', reason => dismissed.push(reason))
    api.button.current = triggerEl
    api.menu.current = api.isOpen ? menuEl : null
    return null
  }

  doc.activeElement = triggerEl
  render(Host, {})
  api.open()
  render(Host, {})
  render(Host, {})
  assert.equal(api.isOpen, true)
  assert.equal(doc.activeElement, firstItem)

  // Focus moves outside menu and trigger without closing the menu; Tab dismisses without yanking focus back.
  doc.activeElement = outsideInput
  const prevTriggerFocus = triggerEl.focused
  win.dispatch('keydown', makeKeyEvent('Tab'))
  render(Host, {})
  assert.equal(api.isOpen, false)
  assert.deepEqual(dismissed, ['tab'])
  assert.equal(doc.activeElement, outsideInput)
  assert.equal(triggerEl.focused, prevTriggerFocus)

  // Same guarantee for ContextMenu.
  const bot = { id: 'b1', name: 'Writer', createdAt: 1 }
  const roster = { bots: [bot], rooms: [], byId: { b1: bot }, roomsById: {}, mainBotIds: [], sections: [] }
  let closed = 0
  const actions = { closeMenu() { closed += 1 }, reportError() {}, setFlags() {}, markUnread() {} }
  const useWork = selector => selector({ waiting: {} })

  doc.activeElement = triggerEl
  const tree = render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10, trigger: triggerEl }, roster, actions, useWork, leaving: true })
  const menuNode = findAll(tree, n => n.props?.role === 'menu')[0]
  menuNode.props.ref.current = menuEl
  render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10, trigger: triggerEl }, roster, actions, useWork, leaving: false })
  assert.equal(doc.activeElement, firstItem)

  doc.activeElement = outsideInput
  const prevCtxTriggerFocus = triggerEl.focused
  win.dispatch('keydown', makeKeyEvent('Tab'))
  assert.equal(closed, 1)
  assert.equal(doc.activeElement, outsideInput)
  assert.equal(triggerEl.focused, prevCtxTriggerFocus)
})

test('ImportMenu scopes stepMenuFocus to menuRef or triggerRef so sibling inputs are never hijacked', () => {
  const { exports: { ImportMenu }, render, doc, win } = loadHarness()
  const outsideInput = makeFakeElement({ tagName: 'INPUT', doc })
  const triggerBtn = makeFakeElement({ tagName: 'BUTTON', doc })
  const firstItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const secondItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const menuDom = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: [firstItem, secondItem] })

  // Inline ImportMenu (no triggerRef): external input keeps ArrowDown/Home/End.
  const inlineTree = render(ImportMenu, {
    sources: [{ id: 'chrome', label: 'Chrome', kind: 'chrome' }],
    lastSourceId: null,
    loading: false,
    busy: false,
    canPaste: true,
    inline: true,
    onFile() {},
    onPaste() {},
    onSource() {},
  })
  const inlineMenuNode = findAll(inlineTree, n => n.props?.role === 'menu')[0]
  inlineMenuNode.props.ref.current = menuDom

  doc.activeElement = outsideInput
  for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
    const ev = makeKeyEvent(key)
    win.dispatch('keydown', ev)
    assert.equal(ev.prevented, false, `inline ImportMenu must not hijack ${key} from sibling input`)
    assert.equal(doc.activeElement, outsideInput)
  }

  // When focus is inside inline ImportMenu, ArrowDown steps through items.
  doc.activeElement = firstItem
  const stepEv = makeKeyEvent('ArrowDown')
  win.dispatch('keydown', stepEv)
  assert.equal(stepEv.prevented, true)
  assert.equal(doc.activeElement, secondItem)

  // Overlay ImportMenu with triggerRef: ArrowDown on trigger steps into menu, external input is still untouched.
  const triggerRef = { current: triggerBtn }
  const overlayTree = render(ImportMenu, {
    sources: [{ id: 'chrome', label: 'Chrome', kind: 'chrome' }],
    lastSourceId: null,
    loading: false,
    busy: false,
    canPaste: true,
    inline: false,
    triggerRef,
    onFile() {},
    onPaste() {},
    onSource() {},
    onClose() {},
  })
  const overlayMenuNode = findAll(overlayTree, n => n.props?.role === 'menu')[0]
  overlayMenuNode.props.ref.current = menuDom

  doc.activeElement = outsideInput
  const outsideEv = makeKeyEvent('ArrowDown')
  win.dispatch('keydown', outsideEv)
  assert.equal(outsideEv.prevented, false)
  assert.equal(doc.activeElement, outsideInput)

  doc.activeElement = triggerBtn
  const triggerEv = makeKeyEvent('ArrowDown')
  win.dispatch('keydown', triggerEv)
  assert.equal(triggerEv.prevented, true)
  assert.equal(doc.activeElement, firstItem)
})

function loadJsdomHarness() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const { window: win } = dom
  const { document: doc } = win
  const fake = makeStatefulReact()
  const mod = { exports: {} }
  const ReactDOM = { createPortal: node => node }
  const fn = new Function(
    'module', 'exports', 'require', 'document', 'window', 'Element', 'Node', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame',
    code,
  )
  fn(
    mod,
    mod.exports,
    id => (id === 'react-dom' ? ReactDOM : id === '@deepseek-ai/dsh-client-ui-primitives' ? {} : fake.React),
    doc,
    win,
    win.Element,
    win.Node,
    win.MutationObserver,
    cb => { cb(); return 1 },
    () => {},
  )
  const render = (Component, props, ...children) => fake.render(fake.React.createElement(Component, props, ...children))
  const dispatchTab = (target, extra = {}) => {
    const ev = new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, ...extra })
    if (extra.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: extra.keyCode })
    target.dispatchEvent(ev)
    return ev
  }
  const dispatchKey = (target, key, extra = {}) => {
    const ev = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra })
    if (extra.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: extra.keyCode })
    target.dispatchEvent(ev)
    return ev
  }
  return { dom, win, doc, exports: mod.exports, render, dispatchTab, dispatchKey, cleanup: () => dom.window.close() }
}

test('CJK IME composition (isComposing / keyCode 229) is ignored by stepMenuFocus, handleMenuTab, ContextMenu, SectionMenu, and AgentMenu', () => {
  const { exports: { stepMenuFocus, handleMenuTab, ContextMenu }, render, doc, win } = loadHarness()
  const triggerEl = makeFakeElement({ tagName: 'BUTTON', doc })
  const searchInput = makeFakeElement({ tagName: 'INPUT', doc })
  const firstItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const secondItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const menuEl = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: [searchInput, firstItem, secondItem] })

  // stepMenuFocus ignores ArrowDown/ArrowUp/Home/End during IME composition (with or without trigger).
  doc.activeElement = searchInput
  for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
      const ev = makeKeyEvent(key, extra)
      assert.equal(stepMenuFocus(menuEl, ev), false)
      assert.equal(ev.prevented, false)
      assert.equal(doc.activeElement, searchInput)
    }
  }

  // handleMenuTab ignores Tab during IME composition.
  let dismissed = 0
  for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
    const ev = makeKeyEvent('Tab', extra)
    assert.equal(handleMenuTab(menuEl, triggerEl, ev, () => { dismissed += 1 }), false)
    assert.equal(ev.prevented, false)
    assert.equal(dismissed, 0)
    assert.equal(doc.activeElement, searchInput)
  }

  // ContextMenu, SectionMenu, and AgentMenu ignore Tab during IME composition.
  const bot = { id: 'b1', name: 'Writer', createdAt: 1 }
  const agent = { id: 'a1', name: 'Agent', pinned: false }
  const section = { id: 'sec1', name: 'Work', color: 'blue' }
  const roster = {
    bots: [bot],
    rooms: [],
    byId: { b1: bot },
    roomsById: {},
    agentsById: { a1: agent },
    mainBotIds: [],
    sections: [section],
  }
  const useWork = selector => selector({ waiting: {} })

  for (const menu of [
    { kind: 'bot', id: 'b1', x: 10, y: 10, trigger: triggerEl },
    { kind: 'section', id: 'sec1', x: 10, y: 10, trigger: triggerEl },
    { kind: 'agent', id: 'a1', x: 10, y: 10, trigger: triggerEl },
  ]) {
    let closed = 0
    const actions = { closeMenu() { closed += 1 }, reportError() {}, setFlags() {}, markUnread() {}, removeAgent() {}, saveSection() {}, deleteSection() {}, beginSectionRename() {}, openNewChat() {}, reorderSections() {} }
    doc.activeElement = triggerEl
    const tree = render(ContextMenu, { menu, roster, actions, useWork, leaving: false })
    const menuNode = findAll(tree, n => n.props?.role === 'menu')[0]
    menuNode.props.ref.current = menuEl
    doc.activeElement = firstItem

    for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
      const ev = makeKeyEvent('Tab', extra)
      win.dispatch('keydown', ev)
      assert.equal(closed, 0, `${menu.kind} must not close on Tab during IME composition`)
      assert.equal(doc.activeElement, firstItem)
    }

    // Normal Tab still closes and restores trigger focus.
    const normalTab = makeKeyEvent('Tab')
    win.dispatch('keydown', normalTab)
    assert.equal(closed, 1, `${menu.kind} should close on non-composing Tab`)
    assert.equal(doc.activeElement, triggerEl)
  }
})

test('JSDOM: handleMenuTab navigates FolderMenu Done button and typeView controls before exiting menu', () => {
  const { doc, exports: { handleMenuTab }, dispatchTab, cleanup } = loadJsdomHarness()
  try {
    const trigger = doc.createElement('button')
    trigger.textContent = 'Folder'
    const menu = doc.createElement('div')
    menu.setAttribute('role', 'menu')

    const multiSwitch = doc.createElement('button')
    multiSwitch.setAttribute('role', 'switch')
    multiSwitch.textContent = 'Multiple'

    const doneBtn = doc.createElement('button')
    doneBtn.className = 'bt-folder-mode-done'
    doneBtn.textContent = 'Done'

    const folderA = doc.createElement('button')
    folderA.setAttribute('role', 'menuitemcheckbox')
    folderA.textContent = 'Folder A'

    const folderB = doc.createElement('button')
    folderB.setAttribute('role', 'menuitemcheckbox')
    folderB.textContent = 'Folder B'

    menu.append(multiSwitch, doneBtn, folderA, folderB)
    doc.body.append(trigger, menu)

    let dismissed = 0
    const onDismiss = () => { dismissed += 1 }
    const tabFrom = (el, extra = {}) => {
      el.focus()
      const ev = dispatchTab(el, extra)
      handleMenuTab(menu, trigger, ev, onDismiss)
      return ev
    }

    // Switch -> Done (non-menuitem neighbor keeps menu open).
    let ev = tabFrom(multiSwitch)
    assert.equal(ev.defaultPrevented, true)
    assert.equal(dismissed, 0)
    assert.equal(doc.activeElement, doneBtn)

    // Done -> Folder A (does NOT close menu!).
    ev = tabFrom(doneBtn)
    assert.equal(ev.defaultPrevented, true)
    assert.equal(dismissed, 0)
    assert.equal(doc.activeElement, folderA)

    // Shift+Tab from Folder A -> Done -> Switch.
    ev = tabFrom(folderA, { shiftKey: true })
    assert.equal(ev.defaultPrevented, true)
    assert.equal(dismissed, 0)
    assert.equal(doc.activeElement, doneBtn)

    ev = tabFrom(doneBtn, { shiftKey: true })
    assert.equal(ev.defaultPrevented, true)
    assert.equal(dismissed, 0)
    assert.equal(doc.activeElement, multiSwitch)

    // Tab from Folder A (next neighbor is also a menuitem) exits menu and restores trigger focus.
    ev = tabFrom(folderA)
    assert.equal(ev.defaultPrevented, false)
    assert.equal(dismissed, 1)
    assert.equal(doc.activeElement, trigger)

    // FolderMenu typeView: Back -> input -> Use this folder -> exits at boundaries.
    const typeMenu = doc.createElement('div')
    typeMenu.setAttribute('role', 'menu')
    const backBtn = doc.createElement('button')
    backBtn.className = 'bt-folder-back'
    const pathInput = doc.createElement('input')
    const useBtn = doc.createElement('button')
    useBtn.className = 'bt-folder-use'
    typeMenu.append(backBtn, pathInput, useBtn)
    doc.body.append(typeMenu)

    dismissed = 0
    backBtn.focus()
    ev = dispatchTab(backBtn)
    handleMenuTab(typeMenu, trigger, ev, onDismiss)
    assert.equal(doc.activeElement, pathInput)
    assert.equal(dismissed, 0)

    ev = dispatchTab(pathInput)
    handleMenuTab(typeMenu, trigger, ev, onDismiss)
    assert.equal(doc.activeElement, useBtn)
    assert.equal(dismissed, 0)

    // Tab at last control in typeView dismisses and restores trigger.
    ev = dispatchTab(useBtn)
    handleMenuTab(typeMenu, trigger, ev, onDismiss)
    assert.equal(dismissed, 1)
    assert.equal(doc.activeElement, trigger)
  } finally {
    cleanup()
  }
})

test('JSDOM: open useAnchoredMenu inside a Dialog with useModalFocusTrap handles Tab priority and IME cleanly', () => {
  const { doc, exports: { useAnchoredMenu, useModalFocusTrap }, render, dispatchTab, cleanup } = loadJsdomHarness()
  try {
    const dialog = doc.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    const prevBtn = doc.createElement('button')
    prevBtn.textContent = 'Previous'
    const triggerBtn = doc.createElement('button')
    triggerBtn.textContent = 'Choose model'
    const nextBtn = doc.createElement('button')
    nextBtn.textContent = 'Next'
    dialog.append(prevBtn, triggerBtn, nextBtn)

    const menuEl = doc.createElement('div')
    menuEl.setAttribute('role', 'menu')
    const searchInput = doc.createElement('input')
    searchInput.type = 'search'
    const optAlpha = doc.createElement('button')
    optAlpha.setAttribute('role', 'menuitemradio')
    optAlpha.textContent = 'Alpha'
    const optBeta = doc.createElement('button')
    optBeta.setAttribute('role', 'menuitemradio')
    optBeta.textContent = 'Beta'
    menuEl.append(searchInput, optAlpha, optBeta)
    doc.body.append(dialog)

    const dismissed = []
    let menuApi
    function ModalWithMenu() {
      const dialogRef = { current: dialog }
      useModalFocusTrap(dialogRef, true)
      menuApi = useAnchoredMenu(240, 'right', reason => dismissed.push(reason))
      menuApi.button.current = triggerBtn
      if (menuApi.isOpen) {
        if (!menuEl.isConnected) doc.body.append(menuEl)
        menuApi.menu.current = menuEl
      } else {
        if (menuEl.isConnected) menuEl.remove()
        menuApi.menu.current = null
      }
      return null
    }

    render(ModalWithMenu, {})
    triggerBtn.focus()

    // Open menu and place focus in embedded search input.
    menuApi.open()
    render(ModalWithMenu, {})
    render(ModalWithMenu, {})
    assert.equal(menuApi.isOpen, true)
    searchInput.focus()
    assert.equal(doc.activeElement, searchInput)

    // CJK IME Tab in search input is ignored by both useModalFocusTrap and handleMenuTab.
    const imeEv = dispatchTab(searchInput, { isComposing: true })
    assert.equal(imeEv.defaultPrevented, false)
    assert.equal(doc.activeElement, searchInput)
    assert.equal(menuApi.isOpen, true)

    // Normal Tab from search input moves to first menu item (menu wins over modal trap).
    const tabToItem = dispatchTab(searchInput)
    render(ModalWithMenu, {})
    assert.equal(tabToItem.defaultPrevented, true)
    assert.equal(menuApi.isOpen, true)
    assert.equal(doc.activeElement, optAlpha)

    // Tab from menu item dismisses menu, restores trigger, and modal trap advances to nextBtn.
    const tabOut = dispatchTab(optAlpha)
    render(ModalWithMenu, {})
    assert.equal(tabOut.defaultPrevented, true)
    assert.equal(menuApi.isOpen, false)
    assert.deepEqual(dismissed, ['tab'])
    assert.equal(doc.activeElement, nextBtn)
  } finally {
    cleanup()
  }
})

test('JSDOM: useInlineMenu marks closing menu inert synchronously on Tab so default Tab skips lingering menu to next sibling, and clears inert on reopen', () => {
  const { doc, exports: { useInlineMenu }, render, dispatchTab, cleanup } = loadJsdomHarness()
  try {
    const root = doc.createElement('div')
    const triggerBtn = doc.createElement('button')
    triggerBtn.textContent = 'Model'
    const menuEl = doc.createElement('div')
    menuEl.setAttribute('role', 'menu')
    const searchInput = doc.createElement('input')
    searchInput.type = 'search'
    const modelA = doc.createElement('button')
    modelA.setAttribute('role', 'menuitemradio')
    modelA.textContent = 'Model A'
    const modelB = doc.createElement('button')
    modelB.setAttribute('role', 'menuitemradio')
    modelB.textContent = 'Model B'
    menuEl.append(searchInput, modelA, modelB)
    const permissionsBtn = doc.createElement('button')
    permissionsBtn.textContent = 'Permissions'
    root.append(triggerBtn, menuEl)
    doc.body.append(root, permissionsBtn)

    let api
    function InlineModelHost() {
      api = useInlineMenu()
      api.root.current = root
      api.button.current = triggerBtn
      // Simulate Collapse keeping menuEl mounted in the DOM during exit linger.
      api.menu.current = menuEl
      return null
    }

    render(InlineModelHost, {})
    triggerBtn.focus()
    api.open()
    render(InlineModelHost, {})
    assert.equal(api.isOpen, true)
    assert.equal(menuEl.inert, false)
    assert.equal(doc.activeElement, searchInput)

    // Tab from search input -> first model item (stays open).
    const tabToItem = dispatchTab(searchInput)
    assert.equal(tabToItem.defaultPrevented, true)
    assert.equal(doc.activeElement, modelA)

    // Tab from model item -> restores trigger and marks menuEl inert BEFORE React re-renders,
    // so the browser's default Tab skips the lingering in-flow menu and lands on Permissions.
    const tabOut = dispatchTab(modelA)
    assert.equal(tabOut.defaultPrevented, false)
    assert.equal(doc.activeElement, triggerBtn)
    assert.equal(menuEl.inert, true)
    const tabbable = [...doc.querySelectorAll('button, input')].filter(el => {
      for (let node = el; node; node = node.parentElement) {
        if (node.inert) return false
      }
      return true
    })
    assert.equal(tabbable[tabbable.indexOf(doc.activeElement) + 1], permissionsBtn)

    // React flushes close while menuEl stays mounted in Collapse linger.
    render(InlineModelHost, {})
    assert.equal(api.isOpen, false)
    assert.equal(menuEl.inert, true)

    // Reopening during linger clears inert and refocuses the reused search input (not modelA).
    triggerBtn.focus()
    api.open()
    render(InlineModelHost, {})
    assert.equal(api.isOpen, true)
    assert.equal(menuEl.inert, false)
    assert.equal(doc.activeElement, searchInput)
  } finally {
    cleanup()
  }
})

test('JSDOM: useAnchoredMenu reopening during exit linger refocuses reused search input instead of first menuitem', () => {
  const { doc, win, exports: { useAnchoredMenu }, render, cleanup } = loadJsdomHarness()
  try {
    const triggerBtn = doc.createElement('button')
    triggerBtn.textContent = 'Model'
    const menuEl = doc.createElement('div')
    menuEl.setAttribute('role', 'menu')
    const searchInput = doc.createElement('input')
    searchInput.type = 'search'
    const firstModel = doc.createElement('button')
    firstModel.setAttribute('role', 'menuitemradio')
    firstModel.textContent = 'Model A'
    menuEl.append(searchInput, firstModel)
    doc.body.append(triggerBtn, menuEl)

    let api
    function LingerSearchHost() {
      api = useAnchoredMenu(240, 'right')
      api.button.current = triggerBtn
      // Keep menuEl attached across close/reopen to simulate useLinger exit window.
      api.menu.current = menuEl
      return null
    }

    render(LingerSearchHost, {})
    triggerBtn.focus()
    api.open()
    render(LingerSearchHost, {})
    render(LingerSearchHost, {})
    assert.equal(api.isOpen, true)
    assert.equal(doc.activeElement, searchInput)

    // Close via Escape -> restores trigger and marks lingering menu inert.
    const esc = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    searchInput.dispatchEvent(esc)
    render(LingerSearchHost, {})
    assert.equal(api.isOpen, false)
    assert.equal(doc.activeElement, triggerBtn)
    assert.equal(menuEl.inert, true)

    // Reopen before exit linger finishes -> clears inert and focuses searchInput, not firstModel.
    api.open()
    render(LingerSearchHost, {})
    render(LingerSearchHost, {})
    assert.equal(api.isOpen, true)
    assert.equal(menuEl.inert, false)
    assert.equal(doc.activeElement, searchInput)
  } finally {
    cleanup()
  }
})

test('JSDOM: focusFirstMenuItem prefers first menuitem* over leading role="switch" in FolderMenu multi-select, while Arrow keys still reach switch', () => {
  const { doc, win, exports: { focusFirstMenuItem, stepMenuFocus }, cleanup } = loadJsdomHarness()
  try {
    const trigger = doc.createElement('button')
    const menu = doc.createElement('div')
    menu.setAttribute('role', 'menu')
    const multiSwitch = doc.createElement('button')
    multiSwitch.setAttribute('role', 'switch')
    const doneBtn = doc.createElement('button')
    doneBtn.className = 'bt-folder-mode-done'
    const firstFolder = doc.createElement('button')
    firstFolder.setAttribute('role', 'menuitemcheckbox')
    const secondFolder = doc.createElement('button')
    secondFolder.setAttribute('role', 'menuitemcheckbox')
    menu.append(multiSwitch, doneBtn, firstFolder, secondFolder)
    doc.body.append(trigger, menu)

    trigger.focus()
    assert.equal(focusFirstMenuItem(menu), true)
    assert.equal(doc.activeElement, firstFolder, 'initial focus lands on first folder menuitem, not Multiple switch')

    // ArrowUp from firstFolder steps onto the Multiple switch.
    const upEv = new win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })
    assert.equal(stepMenuFocus(menu, upEv, trigger), true)
    assert.equal(doc.activeElement, multiSwitch)

    // Menu with only a switch still falls back to focusing it.
    const switchOnlyMenu = doc.createElement('div')
    switchOnlyMenu.setAttribute('role', 'menu')
    const soloSwitch = doc.createElement('button')
    soloSwitch.setAttribute('role', 'switch')
    switchOnlyMenu.append(soloSwitch)
    doc.body.append(switchOnlyMenu)
    trigger.focus()
    assert.equal(focusFirstMenuItem(switchOnlyMenu), true)
    assert.equal(doc.activeElement, soloSwitch)
  } finally {
    cleanup()
  }
})

test('JSDOM: ContextMenu and SectionMenu restore focus to explicit menu.trigger (not prior activeElement) and mark closing menu inert on Tab/Escape', () => {
  const { doc, win, exports: { ContextMenu }, render, cleanup } = loadJsdomHarness()
  try {
    const composer = doc.createElement('textarea')
    const botRowBtn = doc.createElement('button')
    botRowBtn.textContent = 'Writer'
    const nextRowBtn = doc.createElement('button')
    nextRowBtn.textContent = 'Next Bot'
    const menuEl = doc.createElement('div')
    menuEl.setAttribute('role', 'menu')
    const menuItem = doc.createElement('button')
    menuItem.setAttribute('role', 'menuitem')
    menuItem.textContent = 'Pin'
    menuEl.append(menuItem)
    doc.body.append(composer, botRowBtn, nextRowBtn, menuEl)

    const bot = { id: 'b1', name: 'Writer', createdAt: 1 }
    const sec = { id: 's1', name: 'Work', color: 'green' }
    const roster = { bots: [bot], rooms: [], byId: { b1: bot }, roomsById: {}, mainBotIds: [], sections: [sec] }
    let closed = 0
    const actions = {
      closeMenu() { closed += 1 },
      reportError() {},
      setFlags() {},
      markUnread() {},
      saveSection() {},
      beginSectionRename() {},
      openNewChat() {},
      reorderSections() {},
      deleteSection() {},
    }
    const useWork = selector => selector({ waiting: {} })

    // Focus sits in composer (e.g. Firefox right-click on a sidebar row does not focus the row).
    composer.focus()
    assert.equal(doc.activeElement, composer)

    const tree = render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10, trigger: botRowBtn }, roster, actions, useWork, leaving: true })
    const menuNode = findAll(tree, n => n.props?.role === 'menu')[0]
    menuNode.props.ref.current = menuEl
    render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10, trigger: botRowBtn }, roster, actions, useWork, leaving: false })
    assert.equal(doc.activeElement, menuItem)

    // Escape restores focus to botRowBtn (NOT composer) and marks menuEl inert synchronously.
    const esc = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    menuItem.dispatchEvent(esc)
    assert.equal(closed, 1)
    assert.equal(menuEl.inert, true)
    assert.equal(doc.activeElement, botRowBtn)

    // Reopen and dismiss via Tab -> restores botRowBtn, marks menuEl inert so default Tab skips lingering menuEl.
    render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10, trigger: botRowBtn }, roster, actions, useWork, leaving: true })
    render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10, trigger: botRowBtn }, roster, actions, useWork, leaving: false })
    assert.equal(menuEl.inert, false)
    assert.equal(doc.activeElement, menuItem)

    const tab = new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    menuItem.dispatchEvent(tab)
    assert.equal(closed, 2)
    assert.equal(tab.defaultPrevented, false)
    assert.equal(menuEl.inert, true)
    assert.equal(doc.activeElement, botRowBtn)
    const tabbable = [...doc.querySelectorAll('textarea, button')].filter((el) => {
      for (let node = el; node; node = node.parentElement) {
        if (node.inert) return false
      }
      return true
    })
    assert.equal(tabbable.includes(menuItem), false, 'lingering ContextMenu items are excluded from Tab order')
    assert.equal(tabbable[tabbable.indexOf(botRowBtn) + 1], nextRowBtn, 'default Tab advances to next sidebar row')

    // Without explicit menu.trigger, ContextMenu does not snap focus back to prior activeElement (composer).
    composer.focus()
    const noTriggerTree = render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10 }, roster, actions, useWork, leaving: true })
    const noTriggerNode = findAll(noTriggerTree, n => n.props?.role === 'menu')[0]
    noTriggerNode.props.ref.current = menuEl
    render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10 }, roster, actions, useWork, leaving: false })
    assert.equal(doc.activeElement, menuItem)
    menuItem.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    assert.equal(closed, 3)
    assert.notEqual(doc.activeElement, composer, 'omitting menu.trigger must not restore focus to unrelated prior activeElement')

    // SectionMenu restores focus to its explicit Dots/Add trigger button and marks inert synchronously.
    const dotsBtn = doc.createElement('button')
    dotsBtn.textContent = 'Section actions'
    doc.body.append(dotsBtn)
    composer.focus()
    const secMenuEl = doc.createElement('div')
    secMenuEl.setAttribute('role', 'menu')
    const secItem = doc.createElement('button')
    secItem.setAttribute('role', 'menuitem')
    secItem.textContent = 'Rename section'
    secMenuEl.append(secItem)
    doc.body.append(secMenuEl)

    const secTree = render(ContextMenu, { menu: { kind: 'section', id: 's1', x: 10, y: 10, trigger: dotsBtn }, roster, actions, useWork, leaving: true })
    const secNode = findAll(secTree, n => n.props?.role === 'menu')[0]
    secNode.props.ref.current = secMenuEl
    render(ContextMenu, { menu: { kind: 'section', id: 's1', x: 10, y: 10, trigger: dotsBtn }, roster, actions, useWork, leaving: false })
    assert.equal(doc.activeElement, secItem)
    secItem.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    assert.equal(closed, 4)
    assert.equal(secMenuEl.inert, true)
    assert.equal(doc.activeElement, dotsBtn)
  } finally {
    cleanup()
  }
})

test('JSDOM: useAnchoredMenu non-menu role="region" popover allows Tab into plain buttons (ContextMeter Compact conversation)', () => {
  const { doc, win, exports: { useAnchoredMenu }, render, cleanup } = loadJsdomHarness()
  try {
    const beforeBtn = doc.createElement('button')
    beforeBtn.textContent = 'Model'
    const triggerBtn = doc.createElement('button')
    triggerBtn.setAttribute('aria-haspopup', 'dialog')
    triggerBtn.textContent = 'Context usage: 45%'
    triggerBtn.getBoundingClientRect = () => ({ left: 100, right: 220, top: 40, bottom: 72, width: 120, height: 32 })
    const afterBtn = doc.createElement('button')
    afterBtn.textContent = 'Send'

    const regionEl = doc.createElement('div')
    regionEl.setAttribute('role', 'region')
    regionEl.setAttribute('aria-label', 'Context usage')
    const compactBtn = doc.createElement('button')
    compactBtn.type = 'button'
    compactBtn.textContent = 'Compact conversation'
    regionEl.append(compactBtn)
    doc.body.append(beforeBtn, triggerBtn, afterBtn, regionEl)

    const reasons = []
    let api
    function ContextMeterHarness() {
      api = useAnchoredMenu(256, 'left', (reason) => { reasons.push(reason) })
      api.button.current = triggerBtn
      api.menu.current = regionEl
      return null
    }
    const openPopover = () => {
      api.open()
      render(ContextMeterHarness, {})
      render(ContextMeterHarness, {})
    }

    render(ContextMeterHarness, {})
    triggerBtn.focus()
    assert.equal(doc.activeElement, triggerBtn)

    // Opening the region popover keeps focus on the trigger (plain button is not a menuitem).
    openPopover()
    assert.equal(api.isOpen, true)
    assert.equal(regionEl.inert, false)
    assert.equal(doc.activeElement, triggerBtn)

    // Tab from trigger moves focus into Compact conversation without dismissing the popover.
    const tabInto = new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    triggerBtn.dispatchEvent(tabInto)
    assert.equal(tabInto.defaultPrevented, true, 'Tab from trigger enters non-menu popover control')
    assert.equal(api.isOpen, true, 'popover stays open while focusing its button')
    assert.equal(regionEl.inert, false)
    assert.equal(doc.activeElement, compactBtn, 'Compact conversation button receives focus')

    // Shift+Tab from first control in non-menu popover returns to trigger without dismissing.
    const shiftTabBack = new win.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    compactBtn.dispatchEvent(shiftTabBack)
    assert.equal(shiftTabBack.defaultPrevented, true)
    assert.equal(api.isOpen, true)
    assert.equal(doc.activeElement, triggerBtn)

    // Shift+Tab from trigger dismisses popover so browser default Shift+Tab moves to previous control.
    const shiftTabOut = new win.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    triggerBtn.dispatchEvent(shiftTabOut)
    render(ContextMeterHarness, {})
    assert.equal(shiftTabOut.defaultPrevented, false)
    assert.equal(api.isOpen, false)
    assert.deepEqual(reasons, ['tab'])
    assert.equal(regionEl.inert, true)
    assert.equal(doc.activeElement, triggerBtn)

    // Reopen -> Tab into Compact conversation -> Tab past last control dismisses and advances past trigger.
    openPopover()
    assert.equal(api.isOpen, true)
    assert.equal(regionEl.inert, false)
    triggerBtn.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    assert.equal(doc.activeElement, compactBtn)

    const tabPastEnd = new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    compactBtn.dispatchEvent(tabPastEnd)
    render(ContextMeterHarness, {})
    assert.equal(tabPastEnd.defaultPrevented, false)
    assert.equal(api.isOpen, false)
    assert.deepEqual(reasons, ['tab', 'tab'])
    assert.equal(regionEl.inert, true)
    assert.equal(doc.activeElement, triggerBtn)

    // When the non-menu popover has no enabled controls (e.g. compact disabled), Tab from trigger dismisses cleanly.
    compactBtn.disabled = true
    openPopover()
    assert.equal(api.isOpen, true)
    const tabDisabled = new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    triggerBtn.dispatchEvent(tabDisabled)
    render(ContextMeterHarness, {})
    assert.equal(tabDisabled.defaultPrevented, false)
    assert.equal(api.isOpen, false)
    assert.deepEqual(reasons, ['tab', 'tab', 'tab'])
    assert.equal(regionEl.inert, true)
  } finally {
    cleanup()
  }
})

