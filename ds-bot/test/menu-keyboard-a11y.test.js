import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const code = await loadClientBundle(`
  export { MENU_ITEM_SELECTOR, focusFirstMenuItem, restoreFocus, stepMenuFocus } from './src/client/motion.js'
  export { PopoverMenu, useAnchoredMenu, useInlineMenu } from './src/client/ui/popover.js'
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
  const role = el.role ?? ''
  if (el.tagName === 'BUTTON' && role.startsWith('menuitem') && !el.disabled) return true
  if (el.tagName === 'A' && role.startsWith('menuitem') && el.getAttribute('aria-disabled') !== 'true') return true
  if (el.tagName === 'BUTTON' && role === 'switch' && !el.disabled) return true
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

test('stepMenuFocus ignores external inputs when trigger is omitted or null, and steps from menu container or trigger', () => {
  const { exports: { stepMenuFocus }, doc } = loadHarness()
  const outside = makeFakeElement({ tagName: 'BUTTON', doc })
  const first = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const disabled = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', disabled: true, doc })
  const second = makeFakeElement({ tagName: 'BUTTON', role: 'menuitemradio', doc })
  const third = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  const menu = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: [first, disabled, second, third] })

  // Outside focus (e.g. unrelated input) with omitted or null trigger must NEVER be hijacked.
  const externalInput = makeFakeElement({ tagName: 'INPUT', doc })
  doc.activeElement = externalInput
  const ignoredUndef = makeKeyEvent('ArrowDown')
  assert.equal(stepMenuFocus(menu, ignoredUndef), false)
  assert.equal(ignoredUndef.prevented, false)
  assert.equal(doc.activeElement, externalInput)

  const ignoredNull = makeKeyEvent('ArrowUp')
  assert.equal(stepMenuFocus(menu, ignoredNull, null), false)
  assert.equal(ignoredNull.prevented, false)
  assert.equal(doc.activeElement, externalInput)

  // Focus on the menu container itself steps into menu items even when trigger is omitted.
  doc.activeElement = menu
  const down = makeKeyEvent('ArrowDown')
  assert.equal(stepMenuFocus(menu, down), true)
  assert.equal(down.prevented, true)
  assert.equal(doc.activeElement, first)

  // ArrowDown steps over disabled item to menuitemradio.
  assert.equal(stepMenuFocus(menu, makeKeyEvent('ArrowDown')), true)
  assert.equal(doc.activeElement, second)

  // Focus on menu container: ArrowUp focuses last item, Home focuses first, End focuses last.
  doc.activeElement = menu
  assert.equal(stepMenuFocus(menu, makeKeyEvent('ArrowUp')), true)
  assert.equal(doc.activeElement, third)
  doc.activeElement = menu
  assert.equal(stepMenuFocus(menu, makeKeyEvent('Home')), true)
  assert.equal(doc.activeElement, first)
  doc.activeElement = menu
  assert.equal(stepMenuFocus(menu, makeKeyEvent('End')), true)
  assert.equal(doc.activeElement, third)

  // When an explicit trigger IS passed and focus is elsewhere, stepMenuFocus returns false.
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
  const tree = render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10 }, roster, actions, useWork, leaving: true })
  const menuNode = findAll(tree, n => n.props?.role === 'menu')[0]
  assert.ok(menuNode?.props?.ref)
  menuNode.props.ref.current = menuDom
  render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10 }, roster, actions, useWork, leaving: false })
  assert.equal(doc.activeElement, firstItem, 'ContextMenu moves initial focus to first enabled item on open')
  assert.deepEqual(firstItem.lastFocusOpts, { preventScroll: true })

  // Escape closes and restores connected trigger focus.
  win.dispatch('keydown', makeKeyEvent('Escape'))
  assert.equal(closed, 1)
  assert.equal(doc.activeElement, triggerEl)

  // Tab closes and restores connected trigger focus without preventDefault.
  doc.activeElement = firstItem
  const tabEv = makeKeyEvent('Tab')
  win.dispatch('keydown', tabEv)
  assert.equal(closed, 2)
  assert.equal(tabEv.prevented, false)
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
  const tree = render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10 }, roster, actions, useWork, leaving: true })
  const menuNode = findAll(tree, n => n.props?.role === 'menu')[0]
  menuNode.props.ref.current = menuEl
  render(ContextMenu, { menu: { kind: 'bot', id: 'b1', x: 10, y: 10 }, roster, actions, useWork, leaving: false })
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

test('stepMenuFocus and handleMenuTab ignore CJK IME composition and advance forward from FolderMenu Done button', () => {
  const { exports: { stepMenuFocus, useAnchoredMenu }, render, doc, win } = loadHarness()

  const switchItem = makeFakeElement({ tagName: 'BUTTON', role: 'switch', doc })
  const doneBtn = makeFakeElement({ tagName: 'BUTTON', className: 'bt-folder-mode-done', doc })
  const folderItem = makeFakeElement({ tagName: 'BUTTON', role: 'menuitem', doc })
  doneBtn.classList = { contains: cls => cls === 'bt-folder-mode-done' }
  doneBtn.compareDocumentPosition = other => (other === folderItem ? 4 : 2)
  const menuDom = makeFakeElement({ tagName: 'DIV', role: 'menu', doc, children: [switchItem, doneBtn, folderItem] })
  const triggerBtn = makeFakeElement({ tagName: 'BUTTON', doc })

  // 1. stepMenuFocus ignores ArrowDown during IME composition (isComposing and keyCode 229).
  doc.activeElement = triggerBtn
  assert.equal(stepMenuFocus(menuDom, makeKeyEvent('ArrowDown', { isComposing: true }), triggerBtn), false)
  assert.equal(stepMenuFocus(menuDom, makeKeyEvent('ArrowDown', { keyCode: 229 }), triggerBtn), false)

  // 2. useAnchoredMenu Tab handler ignores IME composition and advances forward from .bt-folder-mode-done.
  let dismissed = 0
  let api = null
  function Harness() {
    api = useAnchoredMenu(200, 'right', () => { dismissed += 1 })
    api.button.current = triggerBtn
    api.menu.current = menuDom
    return null
  }
  render(Harness, {})
  api.open()
  render(Harness, {})
  render(Harness, {})
  assert.equal(api.isOpen, true)

  doc.activeElement = doneBtn
  const imeTab = makeKeyEvent('Tab', { isComposing: true })
  win.dispatch('keydown', imeTab)
  assert.equal(imeTab.prevented, false, 'IME composing Tab must not be intercepted')
  assert.equal(dismissed, 0)

  const ime229 = makeKeyEvent('Tab', { keyCode: 229 })
  win.dispatch('keydown', ime229)
  assert.equal(ime229.prevented, false, 'keyCode 229 Tab must not be intercepted')
  assert.equal(dismissed, 0)

  const normalTab = makeKeyEvent('Tab')
  win.dispatch('keydown', normalTab)
  assert.equal(normalTab.prevented, true, 'Tab from FolderMenu Done moves forward into menu items')
  assert.equal(dismissed, 0, 'Tab from FolderMenu Done must not dismiss the menu')
  assert.equal(doc.activeElement, folderItem, 'focus must move forward to folderItem, not back to switchItem')
})
