import { createElement as h, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { EarlierParts } from './cells.js'
import { syncHostAncestors } from './chat-room.js'
import { EarlierUserAttachments } from './user-message.js'

function findCleanHistoryAnchor(scope, ownHost) {
  const hasForeignEarlier = (root) => {
    for (const node of root.querySelectorAll('.bt-earlier')) {
      if (!ownHost || !ownHost.contains(node)) return true
    }
    return false
  }
  const flow = scope.querySelector('[data-bt-flow]')
  if (flow) {
    if (hasForeignEarlier(flow)) return null
    return flow.parentElement ? { parent: flow.parentElement, before: flow } : null
  }
  const scroller = scope.querySelector('[data-bt-scroll]')
  if (!scroller) return null
  const column = scroller.querySelector('[data-bt-column]') ?? scroller
  if (hasForeignEarlier(column)) return null
  return { parent: column, before: column.firstChild }
}

// In stock DSH plugin mode, a clean part (`/new-part` or content-blocked recovery) has no
// model-facing handoff cell to host `EarlierParts`. Mount `EarlierParts` directly at the top
// of the chat transcript column so earlier history stays inline in the chat panel itself.
export function InlineCleanHistory({ sessionId, headRef, roster, actions, useUi, onMountedChange }) {
  const [portal, setPortal] = useState(null)
  const mountedRef = useRef(onMountedChange)
  mountedRef.current = onMountedChange
  useEffect(() => {
    let lastMounted = null
    const report = (mounted) => {
      if (mounted === lastMounted) return
      lastMounted = mounted
      mountedRef.current?.(mounted)
    }
    if (typeof document === 'undefined' || document.documentElement?.hasAttribute?.('data-dsb-desktop')) {
      setPortal(null)
      report(false)
      return undefined
    }
    const host = document.createElement('div')
    host.className = 'bt-clean-earlier'
    host.setAttribute('data-bt-clean-earlier', '')
    let frame = 0
    let scheduled = false
    let active = true
    const scopeOf = () => {
      if (headRef) {
        const head = headRef.current
        if (!head?.isConnected) return null
        syncHostAncestors(head)
        return head.closest?.('[data-bt-center]') ?? null
      }
      return document.querySelector('[data-bt-center]') ?? null
    }
    const ANCHOR_ATTRS = ['data-bt-center', 'data-bt-flow', 'data-bt-scroll', 'data-bt-column']
    const STRUCTURAL_SELECTOR = '[data-bt-center],[data-bt-flow],[data-bt-scroll],[data-bt-column],.bt-earlier'
    const root = document.body ?? document.documentElement
    let observedTarget = null
    let observedAncestors = []
    const ancestorSet = new Set()
    const collectAncestors = (scope) => {
      const list = []
      let cur = scope?.parentNode ?? null
      while (cur && cur !== root) {
        list.push(cur)
        cur = cur.parentNode ?? null
      }
      if (root && cur === root) list.push(root)
      return list
    }
    const sameList = (a, b) => a.length === b.length && a.every((item, idx) => item === b[idx])
    const bindObserver = (scope) => {
      if (!observer) return
      const nextTarget = scope?.isConnected && host.isConnected && scope.contains(host) ? scope : root
      const nextAncestors = nextTarget === scope ? collectAncestors(scope) : []
      if (nextTarget === observedTarget && sameList(nextAncestors, observedAncestors)) return
      observer.disconnect()
      observedTarget = nextTarget
      observedAncestors = nextAncestors
      ancestorSet.clear()
      for (const anc of nextAncestors) ancestorSet.add(anc)
      if (nextTarget) {
        observer.observe(nextTarget, { childList: true, subtree: true, attributes: true, attributeFilter: ANCHOR_ATTRS })
      }
      // Shallow childList on each ancestor catches unmounting scope.parentNode or any higher container.
      for (const anc of nextAncestors) {
        if (anc !== nextTarget) observer.observe(anc, { childList: true })
      }
    }
    const isStructuralNode = (node, head) => {
      if (!node || node.nodeType !== 1) return false
      if (node === host || host.contains(node)) return false
      if (head && (node === head || node.contains(head))) return true
      if (node.matches?.(STRUCTURAL_SELECTOR)) return true
      return Boolean(node.querySelector?.(STRUCTURAL_SELECTOR))
    }
    const hasStructuralList = (nodes, head) => {
      if (!nodes || nodes.length === 0) return false
      for (let index = 0; index < nodes.length; index += 1) {
        if (isStructuralNode(nodes[index], head)) return true
      }
      return false
    }
    const sync = () => {
      scheduled = false
      frame = 0
      if (!active) return
      const scope = scopeOf()
      const target = scope ? findCleanHistoryAnchor(scope, host) : null
      if (!target) {
        if (host.isConnected) host.remove()
        bindObserver(scope)
        setPortal(null)
        report(false)
        return
      }
      const { parent, before } = target
      if (before !== host && (host.parentElement !== parent || host.nextSibling !== before)) {
        parent.insertBefore(host, before)
      }
      bindObserver(scope)
      const scroller = scope.querySelector('[data-bt-scroll]') ?? parent
      setPortal(prev => (prev?.host === host && prev?.scroller === scroller ? prev : { host, scroller }))
      report(true)
    }
    const schedule = () => {
      if (scheduled) return
      scheduled = true
      const id = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(sync) : setTimeout(sync, 0)
      if (scheduled) frame = id
    }
    const observer = typeof MutationObserver === 'function' && root
      ? new MutationObserver((records) => {
        if (records.every(record => host.contains(record.target))) return
        const head = headRef?.current ?? null
        const scope = host.isConnected ? scopeOf() : null
        if (scope && scope.contains(host)) {
          const relevant = records.some((record) => {
            if (host.contains(record.target)) return false
            if (record.type === 'attributes') return true
            if (ancestorSet.has(record.target)) {
              if (!observedTarget?.isConnected || scope !== observedTarget) return true
              for (let index = 0; index < record.removedNodes.length; index += 1) {
                const removed = record.removedNodes[index]
                if (removed === observedTarget || removed?.contains?.(observedTarget)) return true
              }
              return false
            }
            if (record.target !== scope && !scope.contains(record.target) && !record.target?.contains?.(scope)) {
              return false
            }
            if (record.target === host.parentElement) return true
            return hasStructuralList(record.addedNodes, head) || hasStructuralList(record.removedNodes, head)
          })
          if (!relevant) return
        }
        schedule()
      })
      : null
    sync()
    return () => {
      active = false
      if (frame) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        else clearTimeout(frame)
      }
      observer?.disconnect()
      host.remove()
      setPortal(null)
      report(false)
    }
  }, [sessionId, headRef])
  if (!portal) return null
  return createPortal(
    h(EarlierParts, {
      sessionId,
      roster,
      actions,
      useUi,
      scrollRoot: portal.scroller,
      renderUserAttachments: row => h(EarlierUserAttachments, { row, sessionId }),
    }),
    portal.host,
  )
}
