// In stock DSH plugin mode, a clean part (`/new-part` or content-blocked recovery) has no
// model-facing handoff cell to host `EarlierParts`. Mount `EarlierParts` directly at the top
// of the chat transcript column so earlier history stays inline in the chat panel itself.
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
    const sync = () => {
      scheduled = false
      frame = 0
      if (!active) return
      const scope = scopeOf()
      const target = scope ? findCleanHistoryAnchor(scope, host) : null
      if (!target) {
        if (host.isConnected) host.remove()
        setPortal(null)
        report(false)
        return
      }
      const { parent, before } = target
      if (before !== host && (host.parentElement !== parent || host.nextSibling !== before)) {
        parent.insertBefore(host, before)
      }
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
    const root = document.body ?? document.documentElement
    const observer = typeof MutationObserver === 'function' && root
      ? new MutationObserver((records) => {
        if (records.every(record => host.contains(record.target))) return
        const scope = host.isConnected ? scopeOf() : null
        if (scope && scope.contains(host)) {
          const touchesScope = records.some(record => (
            record.target === scope
            || scope.contains(record.target)
            || Boolean(record.target?.contains?.(scope))
          ))
          if (!touchesScope) return
        }
        schedule()
      })
      : null
    observer?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-bt-center', 'data-bt-flow', 'data-bt-scroll', 'data-bt-column'] })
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
