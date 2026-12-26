// Plugin-only DOM adapter: bridges DSH's private DOM classes/attributes onto DS Bot's
// explicit `data-bt-*` contract so shared client modules never query DSH internals.
// Never imported by the desktop app (`app/ui/src/main.js`).
import { registerHostNodeSync } from './chat-room.js'
import { acquireInert, releaseInert } from './overlay-hooks.js'

const MIRROR_ATTRS = [
  ['data-chat-flow-key', 'data-bt-flow-key'],
  ['data-chat-flow-kind', 'data-bt-flow-kind'],
  ['data-chat-group-key', 'data-bt-group-key'],
  ['data-slot', 'data-bt-slot'],
]
const MIRROR_BY_SOURCE = new Map(MIRROR_ATTRS)

const DIRECT_FLAG_RULES = [
  ['data-conversation-scroll', 'data-bt-scroll'],
  ['data-chat-flow', 'data-bt-flow'],
  ['data-chat-running', 'data-bt-running'],
  ['data-composer-card', 'data-bt-composer'],
  ['data-composer-composing', 'data-bt-composing'],
]
const DIRECT_FLAG_ATTRS = new Map(DIRECT_FLAG_RULES)

const CENTER_SELECTORS = ['[class*="_centerCol"]', '.dshDesktopConversationSurface']
const COLUMN_SELECTORS = ['[data-conversation-scroll] [class*="_column"]', '[data-conversation-scroll] [class*="_scrollBody"]']
const TO_BOTTOM_SELS = ['[class*="_toBottomSlot"] > button']
const COMPOSER_INPUT_SELS = ['[data-composer-input]', '[data-composer-card] [role="textbox"][contenteditable="true"]']

// Single compound selector for one-pass subtree scanning on childList mutations
// (covers stamping, _toBottomSlot tracking, and tail-state detection together).
const ALL_SOURCE_SELECTOR = [
  ...CENTER_SELECTORS,
  ...COLUMN_SELECTORS,
  ...TO_BOTTOM_SELS,
  ...COMPOSER_INPUT_SELS,
  ...DIRECT_FLAG_RULES.map(([attr]) => `[${attr}]`),
  ...MIRROR_ATTRS.map(([from]) => `[${from}]`),
  '[data-chat-following-tail]',
  '[class*="_toBottomSlot"]',
].join(',')

const TAIL_DESCENDANT_SELECTOR = '[data-chat-following-tail],[class*="_toBottomSlot"] > button'
// DS-Bot message bodies never contain DSH shell chrome, so childList mutations
// inside them can be skipped without scanning markdown subtrees.
const MSG_BODY_SELECTOR = '.bt-bubble,.bt-md'

// Elements previously seen with `_toBottomSlot` so unrelated `class` mutations
// across the document never run `:scope > button[data-bt-to-bottom]`.
const knownToBottomSlots = new WeakSet()

const isElement = node => node != null && node.nodeType === 1
const classText = el => (el != null && typeof el.className === 'string' ? el.className : '')
const isMessageBodyRoot = (el) => {
  const cls = classText(el)
  if (!cls.includes('bt-')) return false
  return Boolean(el.classList?.contains('bt-bubble') || el.classList?.contains('bt-md'))
}

function setAttrIfChanged(el, name, value) {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value)
}

function removeAttrIfPresent(el, name) {
  if (el.hasAttribute(name)) el.removeAttribute(name)
}

function syncTailState(scroller) {
  if (!isElement(scroller)) return
  if (!scroller.hasAttribute('data-conversation-scroll')) {
    removeAttrIfPresent(scroller, 'data-bt-following-tail')
    return
  }
  const following = scroller.querySelector('[data-chat-following-tail]') !== null
    ? 'true'
    : (scroller.querySelector('[class*="_toBottomSlot"] > button') !== null ? 'false' : 'true')
  setAttrIfChanged(scroller, 'data-bt-following-tail', following)
}

function syncFlag(el, attr, selectors) {
  let matched = false
  for (const sel of selectors) {
    if (el.matches?.(sel)) { matched = true; break }
  }
  if (matched) setAttrIfChanged(el, attr, '')
  else removeAttrIfPresent(el, attr)
}

function isTailNode(el) {
  if (el.hasAttribute('data-chat-following-tail')) return true
  if (classText(el).includes('_toBottomSlot')) return true
  return el.tagName === 'BUTTON' && (el.hasAttribute('data-bt-to-bottom') || classText(el.parentElement).includes('_toBottomSlot'))
}

function stampOne(el) {
  if (!isElement(el)) return false
  const attrs = el.attributes
  let hasDataOrRole = attrs == null
  if (attrs) {
    for (let i = 0; i < attrs.length; i++) {
      const name = attrs[i].name
      if (name.startsWith('data-') || name === 'role') {
        hasDataOrRole = true
        break
      }
    }
  }
  let touchedTail = false
  if (hasDataOrRole) {
    for (let i = 0; i < DIRECT_FLAG_RULES.length; i++) {
      const [from, to] = DIRECT_FLAG_RULES[i]
      if (el.hasAttribute(from)) setAttrIfChanged(el, to, '')
      else removeAttrIfPresent(el, to)
    }
    for (let i = 0; i < MIRROR_ATTRS.length; i++) {
      const [from, to] = MIRROR_ATTRS[i]
      if (el.hasAttribute(from)) setAttrIfChanged(el, to, el.getAttribute(from) ?? '')
      else removeAttrIfPresent(el, to)
    }
    if (el.hasAttribute('data-composer-input') || el.getAttribute('role') === 'textbox' || el.hasAttribute('data-bt-composer-input')) {
      syncFlag(el, 'data-bt-composer-input', COMPOSER_INPUT_SELS)
    }
    if (el.hasAttribute('data-chat-following-tail')) touchedTail = true
    syncTailState(el)
  }
  const cls = classText(el)
  const hasDshClass = cls !== '' && (cls.includes('_') || cls.includes('dshDesktopConversationSurface'))
  if (hasDshClass) {
    if (cls.includes('_toBottomSlot')) {
      knownToBottomSlots.add(el)
      touchedTail = true
    }
    if (cls.includes('_centerCol') || cls.includes('dshDesktopConversationSurface')) {
      syncFlag(el, 'data-bt-center', CENTER_SELECTORS)
    } else if (hasDataOrRole) {
      removeAttrIfPresent(el, 'data-bt-center')
    }
    if (cls.includes('_column') || cls.includes('_scrollBody')) {
      syncFlag(el, 'data-bt-column', COLUMN_SELECTORS)
    } else if (hasDataOrRole) {
      removeAttrIfPresent(el, 'data-bt-column')
    }
  } else if (hasDataOrRole) {
    removeAttrIfPresent(el, 'data-bt-center')
    removeAttrIfPresent(el, 'data-bt-column')
  }
  const inToBottomSlot = el.tagName === 'BUTTON' && classText(el.parentElement).includes('_toBottomSlot')
  if (inToBottomSlot) {
    knownToBottomSlots.add(el.parentElement)
    touchedTail = true
    syncFlag(el, 'data-bt-to-bottom', TO_BOTTOM_SELS)
  } else if (hasDataOrRole) {
    removeAttrIfPresent(el, 'data-bt-to-bottom')
  }
  return touchedTail
}

export function syncDshAncestors(node) {
  for (let cur = isElement(node) ? node : node?.parentElement; isElement(cur); cur = cur.parentElement) {
    stampOne(cur)
  }
}

function syncDshSubtree(root) {
  if (!root) return false
  let touchedTail = isElement(root) ? stampOne(root) : false
  if (typeof root.querySelectorAll !== 'function') return touchedTail
  // A leaf element has no descendants to match; skip the scan for the many
  // leaf nodes streaming chat appends.
  if (root.firstElementChild == null) return touchedTail
  const matched = root.querySelectorAll(ALL_SOURCE_SELECTOR)
  for (const el of matched) {
    if (stampOne(el)) touchedTail = true
  }
  return touchedTail
}

export function syncDshNode(root) {
  syncDshSubtree(root)
}

function touchesTailNode(node) {
  if (!isElement(node)) return false
  if (isTailNode(node)) return true
  if (node.firstElementChild == null) return false
  return Boolean(node.querySelector?.(TAIL_DESCENDANT_SELECTOR))
}

export function installDshAdapter(doc = document, subscribeCovered) {
  if (!doc) return () => {}
  const root = doc.body ?? doc.documentElement
  if (!root) return () => {}
  syncDshNode(root)
  const unregisterSync = registerHostNodeSync(syncDshAncestors)
  let covered = false
  const held = new Map()
  const release = (column, ariaHidden) => {
    releaseInert(column)
    if (ariaHidden === null) removeAttrIfPresent(column, 'aria-hidden')
    else setAttrIfChanged(column, 'aria-hidden', ariaHidden)
    held.delete(column)
  }
  const syncCover = () => {
    if (!covered && held.size === 0) return
    const columns = new Set(covered ? root.querySelectorAll('[data-bt-center]') : [])
    for (const [column, ariaHidden] of held) {
      if (!columns.has(column)) release(column, ariaHidden)
    }
    for (const column of columns) {
      if (held.has(column)) continue
      held.set(column, column.getAttribute('aria-hidden'))
      acquireInert(column)
      setAttrIfChanged(column, 'aria-hidden', 'true')
    }
  }
  const unsubscribeCovered = subscribeCovered?.(value => {
    if (covered === value) return
    covered = value
    syncCover()
  })
  const dispose = () => {
    unsubscribeCovered?.()
    unregisterSync()
    for (const [column, ariaHidden] of held) release(column, ariaHidden)
  }
  if (typeof MutationObserver !== 'function') return dispose

  const observer = new MutationObserver((records) => {
    const dirtyScrollers = new Set()
    let msgBodyTargets = null
    let scrollerTargets = null
    const isInsideMessageBody = (el) => {
      if (!el) return false
      if (isMessageBodyRoot(el)) return true
      if (msgBodyTargets?.has(el)) return msgBodyTargets.get(el)
      const inside = Boolean(el.closest?.(MSG_BODY_SELECTOR))
      if (!msgBodyTargets) msgBodyTargets = new Map()
      msgBodyTargets.set(el, inside)
      return inside
    }
    const scrollerOf = (el) => {
      if (!el) return null
      if (scrollerTargets?.has(el)) return scrollerTargets.get(el)
      const scroller = el.closest?.('[data-conversation-scroll]') ?? null
      if (!scrollerTargets) scrollerTargets = new Map()
      scrollerTargets.set(el, scroller)
      return scroller
    }
    for (const record of records) {
      if (record.type === 'attributes') {
        const target = record.target
        if (!isElement(target)) continue
        const name = record.attributeName

        if (name === 'class') {
          const cls = classText(target)
          if (cls.includes('_centerCol') || cls.includes('dshDesktopConversationSurface') || target.hasAttribute('data-bt-center')) {
            syncFlag(target, 'data-bt-center', CENTER_SELECTORS)
          }
          if (cls.includes('_column') || cls.includes('_scrollBody') || target.hasAttribute('data-bt-column')) {
            syncFlag(target, 'data-bt-column', COLUMN_SELECTORS)
          }

          const isSlot = cls.includes('_toBottomSlot')
          const wasSlot = !isSlot && knownToBottomSlots.has(target)
          if (isSlot || wasSlot) {
            if (isSlot) knownToBottomSlots.add(target)
            else knownToBottomSlots.delete(target)
            for (const child of target.children ?? []) {
              if (child.tagName === 'BUTTON') syncFlag(child, 'data-bt-to-bottom', TO_BOTTOM_SELS)
            }
            const scroller = scrollerOf(target)
            if (scroller) dirtyScrollers.add(scroller)
          }
          continue
        }

        if (name === 'data-chat-following-tail') {
          const scroller = scrollerOf(target)
          if (scroller) dirtyScrollers.add(scroller)
          continue
        }

        const mirrored = MIRROR_BY_SOURCE.get(name)
        if (mirrored) {
          if (target.hasAttribute(name)) setAttrIfChanged(target, mirrored, target.getAttribute(name) ?? '')
          else removeAttrIfPresent(target, mirrored)
          continue
        }

        const flag = DIRECT_FLAG_ATTRS.get(name)
        if (flag) {
          if (target.hasAttribute(name)) setAttrIfChanged(target, flag, '')
          else removeAttrIfPresent(target, flag)
          if (name === 'data-conversation-scroll') {
            syncTailState(target)
            for (const col of target.querySelectorAll?.('[class*="_column"], [class*="_scrollBody"], [data-bt-column]') ?? []) {
              syncFlag(col, 'data-bt-column', COLUMN_SELECTORS)
            }
          }
          if (name === 'data-composer-card') {
            for (const tb of target.querySelectorAll?.('[role="textbox"][contenteditable="true"], [data-bt-composer-input]') ?? []) {
              syncFlag(tb, 'data-bt-composer-input', COMPOSER_INPUT_SELS)
            }
          }
          continue
        }

        if (name === 'data-composer-input' || name === 'role' || name === 'contenteditable') {
          if (target.hasAttribute('data-composer-input') || target.getAttribute('role') === 'textbox' || target.hasAttribute('data-bt-composer-input')) {
            syncFlag(target, 'data-bt-composer-input', COMPOSER_INPUT_SELS)
          }
        }
        continue
      }
      if (record.type !== 'childList') continue
      const target = isElement(record.target) ? record.target : null
      if (isInsideMessageBody(target)) continue
      for (const added of record.addedNodes) {
        if (!isElement(added) || isMessageBodyRoot(added)) continue
        if (syncDshSubtree(added)) {
          const scroller = added.hasAttribute('data-conversation-scroll') ? added : scrollerOf(target)
          if (scroller) dirtyScrollers.add(scroller)
        }
      }
      if (record.removedNodes.length > 0) {
        const scroller = scrollerOf(target)
        if (scroller && !dirtyScrollers.has(scroller)) {
          const targetIsSlot = target != null && classText(target).includes('_toBottomSlot')
          for (const removed of record.removedNodes) {
            if (!isElement(removed) || isMessageBodyRoot(removed)) continue
            if ((targetIsSlot && removed.tagName === 'BUTTON') || touchesTailNode(removed)) {
              dirtyScrollers.add(scroller)
              break
            }
          }
        }
      }
    }
    for (const scroller of dirtyScrollers) syncTailState(scroller)
    syncCover()
  })

  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      'class',
      'role',
      'contenteditable',
      'data-conversation-scroll',
      'data-chat-following-tail',
      'data-chat-flow',
      'data-chat-running',
      'data-chat-flow-key',
      'data-chat-flow-kind',
      'data-chat-group-key',
      'data-slot',
      'data-composer-card',
      'data-composer-input',
      'data-composer-composing',
    ],
  })
  return () => {
    observer.disconnect()
    dispose()
  }
}
