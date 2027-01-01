// Moving thumbs and lists of settings, menus and panels. The desktop window loads a file whole,
// so keeping them out of motion.js keeps them out of its first load. Import them from motion.js.
import { createElement as h, useEffect, useLayoutEffect, useRef } from 'react'
import { reducedEffects, reducedMotion } from './effects.js'
import { findScrollParent, scrollTrackers } from './scroll-track.js'
import { SPRING_LEAD, SPRING_LIST, SPRING_SHAPE, SPRING_SLIDE, SPRING_TRAIL, glideHome, launch, liveSprings, springFrom } from './springs.js'

const CHOSEN = '[aria-pressed="true"],[aria-selected="true"],[aria-current="page"]'

// One thumb for a row, column, or wrapped grid of choices that glides to the chosen one.
// Attach `box` to the positioned container and `thumb` to an absolutely placed child;
// the thumb appears in place with a new box, then springs on every change of `key`. The
// box gets data-glide once the thumb is placed, so its CSS can drop the chosen item's
// own fill. `selector` finds the chosen item; with none the thumb gets data-hidden.
// `axis: 'both'` tracks full 2D geometry (x, y, width, height) for wrapping tracks.
// `box` takes a ref the caller already holds for the container.
export function useGlide(key, { axis = 'x', selector = CHOSEN, lead = SPRING_LEAD, trail = SPRING_TRAIL, box: given, syncKey } = {}) {
  const ownBox = useRef(null)
  const box = given ?? ownBox
  const thumb = useRef(null)
  const own = useRef(null)
  if (own.current === null) {
    // Round to 0.01px so IEEE-754 noise (e.g. 36.00000000000003) does not trigger
    // redundant width/height layout writes while an equal-size thumb glides.
    const px = value => `${Math.round(Math.max(0, value) * 100) / 100}px`
    own.current = {
      key: undefined, syncKey: undefined, axis, node: null, observedChosen: null, observer: null, thumbNode: null, lastW: '', lastH: '',
      springs: liveSprings((values) => {
        const knob = thumb.current
        if (!knob) return
        const state = own.current
        if (state.thumbNode !== knob) { state.thumbNode = knob; state.lastW = ''; state.lastH = '' }
        const currentAxis = state.axis
        if (currentAxis === 'both') {
          knob.style.transform = `translate3d(${values.x0}px,${values.y0}px,0)`
          const width = px(values.x1 - values.x0)
          const height = px(values.y1 - values.y0)
          if (width !== state.lastW) { state.lastW = width; knob.style.width = width }
          if (height !== state.lastH) { state.lastH = height; knob.style.height = height }
          return
        }
        knob.style.transform = currentAxis === 'x' ? `translateX(${values.start}px)` : `translateY(${values.start}px)`
        const size = px(values.end - values.start)
        if (currentAxis === 'x') {
          if (size !== state.lastW) { state.lastW = size; knob.style.width = size }
        } else if (size !== state.lastH) {
          state.lastH = size
          knob.style.height = size
        }
      }),
    }
  }
  // `jump` places without motion, and only when the chosen item moved: a box that
  // resizes while the thumb is under way does not cut the glide short.
  const place = (jump) => {
    const container = box.current
    const knob = thumb.current
    if (!container || !knob) return
    const currentAxis = own.current.axis
    const chosen = container.querySelector(selector)
    if (own.current.observer && own.current.observedChosen !== chosen) {
      if (own.current.observedChosen) own.current.observer.unobserve(own.current.observedChosen)
      own.current.observedChosen = chosen
      if (chosen) own.current.observer.observe(chosen)
    }
    if (!chosen) { knob.dataset.hidden = ''; return }
    const { springs } = own.current
    const before = springs.target()
    const now = springs.current()
    const hidden = knob.dataset.hidden !== undefined
    if (currentAxis === 'both') {
      const x0 = chosen.offsetLeft
      const x1 = x0 + chosen.offsetWidth
      const y0 = chosen.offsetTop
      const y1 = y0 + chosen.offsetHeight
      const settled = !springs.isRunning() && now?.x0 === x0 && now?.x1 === x1 && now?.y0 === y0 && now?.y1 === y1
      if (!hidden && before?.x0 === x0 && before?.x1 === x1 && before?.y0 === y0 && before?.y1 === y1 && container.dataset.glide !== undefined && (springs.isRunning() || settled)) return
      delete knob.dataset.hidden
      const refX = now?.x0 ?? before?.x0
      const refY = now?.y0 ?? before?.y0
      const forwardX = refX === undefined || x0 >= refX
      const forwardY = refY === undefined || y0 >= refY
      springs.set(
        { x0, x1, y0, y1 },
        {
          x0: forwardX ? trail : lead,
          x1: forwardX ? lead : trail,
          y0: forwardY ? trail : lead,
          y1: forwardY ? lead : trail,
        },
        jump || hidden || before === null || reducedMotion(),
      )
      container.dataset.glide = ''
      return
    }
    const start = currentAxis === 'x' ? chosen.offsetLeft : chosen.offsetTop
    const end = start + (currentAxis === 'x' ? chosen.offsetWidth : chosen.offsetHeight)
    const settled = !springs.isRunning() && now?.start === start && now?.end === end
    if (!hidden && before?.start === start && before?.end === end && container.dataset.glide !== undefined && (springs.isRunning() || settled)) return
    delete knob.dataset.hidden
    const refStart = now?.start ?? before?.start
    const forward = refStart === undefined || start >= refStart
    springs.set({ start, end }, forward ? { start: trail, end: lead } : { start: lead, end: trail }, jump || hidden || before === null || reducedMotion())
    container.dataset.glide = ''
  }
  useLayoutEffect(() => {
    const state = own.current
    const node = box.current
    const axisChanged = axis !== state.axis
    const syncChanged = syncKey !== state.syncKey
    if (node === state.node && key === state.key && !axisChanged && !syncChanged) return
    const keyChanged = key !== state.key
    const fresh = node !== state.node || axisChanged || (!keyChanged && syncChanged)
    state.key = key
    state.syncKey = syncKey
    if (axisChanged) {
      state.axis = axis
      state.lastW = ''
      state.lastH = ''
      state.springs.reset()
      if (thumb.current) {
        thumb.current.style.transform = ''
        thumb.current.style.width = ''
        thumb.current.style.height = ''
      }
    }
    if (node !== state.node) {
      state.observer?.disconnect()
      state.observedChosen = null
      if (!node) state.springs.stop()
      state.node = node
      state.observer = node && typeof ResizeObserver === 'function' ? new ResizeObserver(() => place(true)) : null
      state.observer?.observe(node)
    }
    place(fresh)
  })
  useEffect(() => () => { own.current.observer?.disconnect(); own.current.observer = null; own.current.observedChosen = null; own.current.node = null; own.current.springs.stop() }, [])
  return { box, thumb, sync: () => place(true) }
}

const segButtons = node => Array.from(node.children).filter(child => child.tagName === 'BUTTON' && !child.hidden)
// Checks only the buttons' own geometry — never `node.scrollWidth` — because a gliding
// `.bt-thumb` still positioned at an earlier wider layout would otherwise trigger a false
// overflow when shrinking back down.
function segOverflow(node, buttons) {
  const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null
  const padLeft = parseFloat(style?.paddingLeft) || 0
  const padRight = parseFloat(style?.paddingRight) || 0
  const rightEdge = node.clientWidth - padRight + 1
  return buttons.some(button => button.scrollWidth > button.clientWidth + 1
    || button.offsetLeft < padLeft - 1
    || button.offsetLeft + button.offsetWidth > rightEdge)
}

// Chooses the tightest balanced layout that keeps every button inside the track without
// splitting words mid-word: single row when it fits, symmetric grid for even/6+ counts,
// wrapped rows for odd counts, and a 1-column stack only when even cells are too narrow.
export function fitSegmented(node) {
  if (!node) return undefined
  const buttons = segButtons(node)
  if (buttons.length <= 1 || node.clientWidth === 0) {
    delete node.dataset.layout
    return undefined
  }
  // Reset synchronously before paint to test whether the natural single row fits again.
  delete node.dataset.layout
  if (!segOverflow(node, buttons)) return undefined
  const count = buttons.length
  const candidates = []
  if (count >= 6 && count % 3 === 0) candidates.push('grid-3')
  if (count === 2 || (count >= 4 && count % 2 === 0)) candidates.push('grid-2')
  else if (count > 2) candidates.push('wrap')
  candidates.push('stack')
  for (const layout of candidates) {
    node.dataset.layout = layout
    if (!segOverflow(node, buttons)) return layout
  }
  return node.dataset.layout
}

// Buttons side by side (or in a responsive grid when narrow) over one thumb that glides
// to the pressed one (aria-pressed).
export function Segmented({ label, value, className, children }) {
  const box = useRef(null)
  const fitRef = useRef({ sig: null, parentW: -1, rowW: -1, nodeW: -1, observer: null, node: null })
  const syncThumb = useRef(null)

  const reconcile = (force = false) => {
    const node = box.current
    if (!node) return
    const state = fitRef.current
    const buttons = segButtons(node)
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(buttons[0] ?? node) : null
    const font = cs ? `${cs.fontWeight}\u0000${cs.fontSize}\u0000${cs.fontFamily}` : ''
    const sig = `${font}\u0000${buttons.map(button => button.textContent).join('\u0000')}`
    const parent = node.parentElement
    const row = typeof node.closest === 'function' ? node.closest('.bt-set-row') : null
    const parentW = parent?.clientWidth ?? -1
    const rowW = row?.clientWidth ?? -1
    const nodeW = node.clientWidth
    if (!force && sig === state.sig && parentW === state.parentW && rowW === state.rowW && nodeW === state.nodeW) return
    fitSegmented(node)
    state.sig = sig
    state.parentW = parent?.clientWidth ?? -1
    state.rowW = row?.clientWidth ?? -1
    state.nodeW = node.clientWidth
    syncThumb.current?.()
  }

  useLayoutEffect(() => {
    const node = box.current
    const state = fitRef.current
    if (node !== state.node) {
      state.observer?.disconnect()
      state.node = node
      state.sig = null
      if (node && typeof ResizeObserver === 'function') {
        const observer = new ResizeObserver(() => reconcile(false))
        observer.observe(node)
        if (node.parentElement) observer.observe(node.parentElement)
        const row = typeof node.closest === 'function' ? node.closest('.bt-set-row') : null
        if (row && row !== node.parentElement) observer.observe(row)
        state.observer = observer
      } else {
        state.observer = null
      }
    }
    reconcile(false)
  })
  useEffect(() => {
    let alive = true
    const fonts = typeof document !== 'undefined' ? document.fonts : null
    if (fonts && fonts.status !== 'loaded' && fonts.ready) {
      void fonts.ready.then(() => { if (alive) reconcile(true) }, () => {})
    }
    return () => { alive = false; fitRef.current.observer?.disconnect(); fitRef.current.observer = null; fitRef.current.node = null }
  }, [])

  const glide = useGlide(value, { axis: 'both', box })
  syncThumb.current = glide.sync
  return h('div', { ref: box, className: className ? `bt-seg ${className}` : 'bt-seg', role: 'group', 'aria-label': label },
    h('span', { ref: glide.thumb, className: 'bt-thumb', 'aria-hidden': true }), children)
}

// Children of `list` matching `selector` slide from where they were to where a change of
// `key` put them, on SPRING_LIST, and children that were not there before clear from a
// blur; `id` names a child across renders. offsetTop ignores transforms, so glideHome adds
// what is left of a slide in flight.
export function useFlip(list, key, selector, id = node => node.dataset.flip) {
  const tops = useRef(null)
  useLayoutEffect(() => {
    const container = list.current
    if (!container) return
    const next = new Map()
    const moving = tops.current !== null && !reducedMotion()
    for (const node of container.querySelectorAll(selector)) {
      const name = id(node)
      const top = node.offsetTop
      next.set(name, top)
      if (!moving) continue
      const before = tops.current.get(name)
      if (before === undefined) {
        const noBlur = reducedEffects()
        node.animate([noBlur ? { opacity: 0 } : { opacity: 0, filter: 'blur(4px)' }, noBlur ? { opacity: 1 } : { opacity: 1, filter: 'blur(0)' }], { duration: 180, easing: 'ease-out' })
      } else if (Math.abs(before - top) > 0.5) {
        glideHome(node, before - top, SPRING_LIST, y => ({ transform: `translateY(${y}px)` }))
      }
    }
    tops.current = next
  }, [key])
}

function retainScrollTracker(scroller) {
  if (!scroller || typeof scroller.addEventListener !== 'function') return () => {}
  let entry = scrollTrackers.get(scroller)
  if (!entry) {
    const record = () => { entry.top = scroller.scrollTop ?? 0 }
    entry = { top: scroller.scrollTop ?? 0, refs: 0, record }
    scroller.addEventListener('scroll', record, { passive: true })
    scroller.addEventListener('pointerdown', record, { passive: true, capture: true })
    scroller.addEventListener('keydown', record, { passive: true, capture: true })
    scrollTrackers.set(scroller, entry)
  }
  entry.refs += 1
  let released = false
  return () => {
    if (released) return
    released = true
    entry.refs -= 1
    if (entry.refs <= 0) {
      scroller.removeEventListener('scroll', entry.record)
      scroller.removeEventListener('pointerdown', entry.record, true)
      scroller.removeEventListener('keydown', entry.record, true)
      scrollTrackers.delete(scroller)
    }
  }
}

// Where a tracked scroller stood before this commit changed the page. Reading it now would
// lay the page out first, and a card that has already gone would have pulled it down.
export const scrollTopBefore = scroller => scrollTrackers.get(scroller)?.top ?? scroller.scrollTop ?? 0

// Restores scrollTop after `node.animate` puts a shrinking card back at `fromH` so a
// temporary clamp during synchronous `offsetHeight` measurement never causes a frame-1 jump.
// When `shrunkMax` is provided, only restores if `scrollTop` actually hit that shrunk ceiling
// (preventing a stale cached `savedTop` from undoing a same-frame programmatic scroll-up).
export function restoreClampedScrollTop(scroller, savedTop, shrunkMax = null) {
  if (!scroller || !Number.isFinite(savedTop)) return
  const current = scroller.scrollTop ?? 0
  const entry = scrollTrackers.get(scroller)
  if (shrunkMax !== null && Number.isFinite(shrunkMax) && current < shrunkMax - 1.5) {
    if (entry) entry.top = current
    return
  }
  if (savedTop <= current + 0.5) return
  const max = Math.max(0, (scroller.scrollHeight ?? 0) - (scroller.clientHeight ?? 0))
  const next = Math.min(savedTop, max)
  if (next > current + 0.5) {
    scroller.scrollTop = next
    if (entry) entry.top = scroller.scrollTop ?? next
  }
}

// `box` changes height smoothly when a change of `key` changes its content, so a surface
// reshapes around what it holds instead of jumping. Vertical in-flow morphs default to the
// critically damped SPRING_SLIDE (zero overshoot, so bottom-anchored scrollers never bounce);
// 2D capsule morphs (`width: true`) keep SPRING_SHAPE. A change that comes mid-morph starts
// from the size and the speed on screen. The box clips its content meanwhile. The resting height comes
// from a ResizeObserver: reading it on every render would lay out the page once per render.
export function useMorph(box, key, { width: morphWidth = false, curve = morphWidth ? SPRING_SHAPE : SPRING_SLIDE, preserveScroll = !morphWidth } = {}) {
  const last = useRef({ key, height: null, width: null, node: null, observer: null, scroller: null, scrollerChecked: false, releaseScroll: null })
  useLayoutEffect(() => {
    const node = box.current
    const state = last.current
    if (node !== state.node) {
      state.observer?.disconnect()
      state.releaseScroll?.()
      const scroller = node && preserveScroll ? findScrollParent(node) : null
      Object.assign(state, {
        key,
        height: node ? node.offsetHeight : null,
        width: node ? node.offsetWidth : null,
        node,
        observer: null,
        scroller,
        scrollerChecked: Boolean(node?.isConnected),
        releaseScroll: scroller ? retainScrollTracker(scroller) : null,
      })
      if (!node || typeof ResizeObserver !== 'function') return
      state.observer = new ResizeObserver(([entry]) => {
        if (node.dataset.morph === undefined) {
          state.height = entry.borderBoxSize?.[0]?.blockSize ?? node.offsetHeight
          state.width = entry.borderBoxSize?.[0]?.inlineSize ?? node.offsetWidth
        }
      })
      state.observer.observe(node)
      return
    }
    if (!node || key === state.key) return
    if (preserveScroll && (!state.scrollerChecked || (state.scroller !== null && !state.scroller.isConnected))) {
      state.releaseScroll?.()
      state.scroller = findScrollParent(node)
      state.scrollerChecked = true
      state.releaseScroll = state.scroller ? retainScrollTracker(state.scroller) : null
    }
    const scroller = preserveScroll ? state.scroller : null
    const running = typeof node.getAnimations === 'function'
      ? node.getAnimations().filter(animation => animation.id === 'bt-morph')
      : []
    // When mid-morph, the live animation still holds `node`'s height, so `scroller.scrollTop`
    // is unclamped; otherwise read the cached pre-mutation offset without forcing a flush.
    const savedTop = scroller
      ? (running.length > 0 ? (scroller.scrollTop ?? 0) : (scrollTrackers.get(scroller)?.top ?? null))
      : null
    const fromH = running.length ? node.offsetHeight : state.height
    const fromW = running.length ? node.offsetWidth : state.width
    const flight = running.includes(state.flight?.animation) ? state.flight : null
    const flown = Number(flight?.animation.currentTime) || 0
    const speedH = flight ? flight.dh * flight.curveH.speed(flown) : 0
    const speedW = flight ? flight.dw * flight.curveW.speed(flown) : 0
    for (const animation of running) animation.cancel()
    delete node.dataset.morph
    if (morphWidth) node.style?.removeProperty?.('--bt-morph-w')
    const toH = node.offsetHeight
    const toW = node.offsetWidth
    const dh = fromH !== null && Math.abs(fromH - toH) >= 1
    const dw = morphWidth && fromW !== null && Math.abs(fromW - toW) >= 1
    const shrunkMax = dh && toH < fromH && scroller
      ? Math.max(0, (scroller.scrollHeight ?? 0) - (scroller.clientHeight ?? 0))
      : null
    Object.assign(state, { key, height: toH, width: toW })
    if ((!dh && !dw) || reducedEffects() || typeof node.animate !== 'function') return
    const start = {}
    const end = {}
    if (dh) { start.height = `${fromH}px`; end.height = `${toH}px` }
    if (dw) {
      start.width = `${fromW}px`
      end.width = `${toW}px`
      node.style?.setProperty?.('--bt-morph-w', `${toW}px`)
    }
    node.dataset.morph = ''
    const clearMorph = () => {
      delete node.dataset.morph
      if (morphWidth) node.style?.removeProperty?.('--bt-morph-w')
    }
    const travelH = dh ? toH - fromH : 0
    const travelW = dw ? toW - fromW : 0
    const curveH = springFrom(curve, travelH, speedH)
    const curveW = springFrom(curve, travelW, speedW)
    // Each side keeps its own speed, so a redirected morph samples both into one animation.
    const redirected = curveH !== curve || curveW !== curve
    const duration = Math.max(dh ? curveH.duration : 0, dw ? curveW.duration : 0)
    const frames = redirected ? Array.from({ length: 33 }, (_, index) => {
      const ms = duration * index / 32
      return {
        ...(dh ? { height: `${Math.max(0, fromH + travelH * curveH.progress(ms))}px` } : {}),
        ...(dw ? { width: `${Math.max(0, fromW + travelW * curveW.progress(ms))}px` } : {}),
      }
    }) : [start, end]
    const animation = launch(node, frames, { duration, easing: redirected ? 'linear' : curve.easing, id: 'bt-morph' })
    state.flight = { animation, dh: travelH, dw: travelW, curveH, curveW }
    if (dh && toH < fromH && savedTop !== null) restoreClampedScrollTop(scroller, savedTop, shrunkMax)
    animation.onfinish = clearMorph
    animation.oncancel = () => { if (!node.getAnimations().some(other => other.id === 'bt-morph' && other !== animation)) clearMorph() }
  })
  useEffect(() => () => {
    const state = last.current
    state.observer?.disconnect()
    state.releaseScroll?.()
    state.observer = null
    state.releaseScroll = null
    state.scroller = null
    state.scrollerChecked = false
    state.node = null
  }, [])
}
