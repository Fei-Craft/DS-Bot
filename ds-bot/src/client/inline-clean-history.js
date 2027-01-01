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
    let watchedScope = null
    let watchedFlow = null
    let watchedMode = ''
    const watchedCandidates = new Map()
    const MAX_ANCESTOR_CANDIDATES = 16
    const MAX_CANDIDATE_DEPTH = 3
    const ATTR_FILTER = ['data-bt-center', 'data-bt-flow', 'data-bt-scroll', 'data-bt-column']
    const STRUCTURE_SELECTOR = '[data-bt-flow],[data-bt-scroll],[data-bt-column]'
    const isRelevantNode = (node, checkEarlier) => {
      if (!node || node.nodeType !== 1) return false
      if (node === host || host.contains(node)) return false
      if (checkEarlier && (node.classList?.contains('bt-earlier') || (node.firstElementChild !== null && node.querySelector?.('.bt-earlier') !== null))) return true
      if (node.hasAttribute?.('data-bt-flow') || node.hasAttribute?.('data-bt-scroll') || node.hasAttribute?.('data-bt-column')) return true
      return node.firstElementChild !== null && node.querySelector?.(STRUCTURE_SELECTOR) !== null
    }
    const scopeOf = () => {
      if (headRef) {
        const head = headRef.current
        if (!head?.isConnected) return null
        let scope = head.closest?.('[data-bt-center]') ?? null
        if (!scope) {
          syncHostAncestors(head)
          scope = head.closest?.('[data-bt-center]') ?? null
        }
        return scope
      }
      return document.querySelector('[data-bt-center]') ?? null
    }
    const root = document.body ?? document.documentElement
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
        if (watchedMode === 'scope' && watchedScope?.isConnected) {
          let relevant = false
          for (const record of records) {
            if (record.type === 'attributes') {
              relevant = true
              break
            }
            const target = record.target
            if (watchedFlow?.isConnected && target !== watchedFlow && watchedFlow.contains(target)) {
              for (const n of record.addedNodes) {
                if (isRelevantNode(n, true)) { relevant = true; break }
              }
              if (!relevant) {
                for (const n of record.removedNodes) {
                  if (isRelevantNode(n, true)) { relevant = true; break }
                }
              }
              if (relevant) break
              continue
            }
            if (watchedFlow && target === watchedFlow) {
              for (const n of record.addedNodes) {
                if (isRelevantNode(n, true)) { relevant = true; break }
              }
              if (!relevant) {
                for (const n of record.removedNodes) {
                  if (isRelevantNode(n, true)) { relevant = true; break }
                }
              }
              if (relevant) break
              continue
            }
            // Outside `[data-bt-flow]` inside `scope`: ignore composer-internal churn.
            const el = target?.nodeType === 1 ? target : target?.parentElement
            if (el?.closest?.('[data-bt-composer]')) continue
            relevant = true
            break
          }
          if (!relevant) return
        } else if (watchedMode === 'ancestors') {
          let relevant = false
          for (const record of records) {
            if (record.type === 'attributes') { relevant = true; break }
            if (head && [...record.removedNodes].some(n => n === head || n.contains?.(head))) {
              relevant = true
              break
            }
            for (const n of record.addedNodes) {
              if (isRelevantNode(n, false)) { relevant = true; break }
              if (n?.nodeType === 1 && head) {
                const parentDepth = watchedCandidates.get(record.target)
                if (parentDepth !== undefined) watchCandidate(n, head, parentDepth + 1)
                else if (record.target !== root && record.target?.contains?.(head)) watchCandidate(n, head, 1)
              }
            }
            if (relevant) break
          }
          if (!relevant) return
        } else {
          const scope = host.isConnected ? scopeOf() : null
          if (scope && scope.contains(host)) {
            const touchesScope = records.some(record => (
              record.target === scope
              || scope.contains(record.target)
              || Boolean(record.target?.contains?.(scope))
            ))
            if (!touchesScope) return
          }
        }
        schedule()
      })
      : null
    const watchCandidate = (el, head, depth = 1) => {
      if (!observer || !el || el.nodeType !== 1 || depth > MAX_CANDIDATE_DEPTH) return
      if (watchedCandidates.size >= MAX_ANCESTOR_CANDIDATES || watchedCandidates.has(el)) return
      if (el === host || host.contains(el) || el.hasAttribute?.('data-bt-composer')) return
      if (head && (el === head || el.contains?.(head))) return
      watchedCandidates.set(el, depth)
      observer.observe(el, { childList: true, attributes: true, attributeFilter: ATTR_FILTER })
      if (depth < MAX_CANDIDATE_DEPTH) {
        for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
          if (watchedCandidates.size >= MAX_ANCESTOR_CANDIDATES) break
          watchCandidate(child, head, depth + 1)
        }
      }
    }
    const rebindObserver = (scope, flow) => {
      if (!observer) return
      observer.disconnect()
      watchedCandidates.clear()
      watchedScope = scope
      watchedFlow = flow
      const head = headRef?.current ?? null
      if (scope?.isConnected) {
        watchedMode = 'scope'
        observer.observe(scope, { childList: true, subtree: true, attributes: true, attributeFilter: ATTR_FILTER })
        // Shallow childList watches along ancestors detect `scope` or ancestor replacement/removal
        // without subscribing to `document.body` subtree churn.
        for (let cur = scope.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
          observer.observe(cur, { childList: true })
          if (cur === root) break
        }
        return
      }
      if (head?.isConnected) {
        watchedMode = 'ancestors'
        for (let cur = head.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
          observer.observe(cur, { childList: true, attributes: true, attributeFilter: ATTR_FILTER })
          if (cur !== root) {
            for (let child = cur.firstElementChild; child; child = child.nextElementSibling) {
              watchCandidate(child, head, 1)
            }
          }
          if (cur === root) break
        }
        return
      }
      watchedMode = 'root'
      observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ATTR_FILTER })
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
        rebindObserver(scope, scope?.querySelector?.('[data-bt-flow]') ?? null)
        return
      }
      const { parent, before } = target
      if (before !== host && (host.parentElement !== parent || host.nextSibling !== before)) {
        parent.insertBefore(host, before)
      }
      const flow = scope.querySelector('[data-bt-flow]') ?? null
      const scroller = scope.querySelector('[data-bt-scroll]') ?? parent
      rebindObserver(scope, flow)
      setPortal(prev => (prev?.host === host && prev?.scroller === scroller ? prev : { host, scroller }))
      report(true)
    }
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
