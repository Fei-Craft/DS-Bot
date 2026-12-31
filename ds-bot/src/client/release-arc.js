import { useLayoutEffect, useRef, useState } from 'react'
import { reducedEffects, SPRING_SLIDE, springFrom } from './motion.js'

const wrap = (n, count) => (n % count + count) % count
const clamp = x => Math.max(-1, Math.min(1, x))

// One continuous position for the pointer, trackpad and spring. Only the selected
// index belongs in React state. Repainting the track must not remount a setting.
export function useReleaseArc(cards, leaving) {
  const count = cards.length
  const ids = cards.map(card => card.id).join(',')
  const exiting = useRef(leaving)
  useLayoutEffect(() => { exiting.current = leaving }, [leaving])
  const ref = useRef(null)
  const control = useRef(null)
  const [index, setIndex] = useState(0)
  const move = delta => { if (!leaving) control.current?.move(delta) }
  useLayoutEffect(() => {
    const root = ref.current
    if (!root || !count) return
    setIndex(0)
    const slides = [...root.querySelectorAll('.bt-rn-slide')]
    let target = 0, position = 0, speed = 0, step = 1, angle = 0
    let drag = null, animation = 0, wheelTimer = 0
    const deltaTo = i => count < 3 ? i - position : wrap(i - position + count / 2, count) - count / 2
    function paint() {
      slides.forEach((node, i) => {
        const d = deltaTo(i)
        const distance = Math.abs(d)
        const edge = Math.max(0, Math.min(1, (1.5 - distance) * 2))
        node.style.visibility = edge ? '' : 'hidden'
        if (!edge) return
        const focus = .5 + .5 * Math.cos(Math.PI * Math.min(1, distance))
        const radius = step / Math.sin(angle)
        const x = radius * Math.sin(angle * d)
        const y = radius * (1 - Math.cos(angle * d))
        node.style.transform = distance < .0001 ? 'none'
          : `translate3d(${x}px,${y}px,0) rotate(${angle * d}rad) scale(${.7 + .3 * focus})`
        node.style.opacity = String(edge)
        node.style.setProperty('--rn-light', String(.75 + .25 * focus))
      })
    }
    function measure() {
      const w = root.clientWidth, h = root.clientHeight
      angle = Math.max(.035, Math.min(.15, .21 * w / (h || 1), (window.innerWidth - w) * .00049))
      // Include the inward swing of the smaller ticket's bottom corner.
      step = .85 * w + .35 * h * Math.sin(angle) + Math.min(10, w * .014) || 1
      paint()
    }
    function stop() {
      if (animation) window.cancelAnimationFrame(animation)
      clearTimeout(wheelTimer)
      animation = wheelTimer = 0
    }
    function settle(next) {
      stop()
      target = count < 3 ? Math.max(0, Math.min(count - 1, next)) : next
      setIndex(wrap(target, count))
      const from = position, distance = target - from
      const curve = springFrom(SPRING_SLIDE, distance * step, speed * step)
      const start = window.performance.now()
      function tick(now) {
        const elapsed = now - start
        if (!distance || elapsed >= curve.duration || reducedEffects() || !window.requestAnimationFrame) {
          target = position = wrap(target, count)
          speed = animation = 0
        } else {
          position = from + distance * curve.progress(elapsed)
          speed = distance * curve.speed(elapsed)
          animation = window.requestAnimationFrame(tick)
        }
        paint()
      }
      tick(start)
    }
    function reset() {
      root.style.removeProperty('--rn-x')
      root.style.removeProperty('--rn-y')
    }
    function down(event) {
      if (exiting.current || count < 2 || drag || event.isPrimary === false || event.button !== 0) return
      if (event.target.closest('button,a,input,select,textarea,[contenteditable]')) return
      const slide = event.target.closest('.bt-rn-slide')
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: position,
        last: event.clientX, time: event.timeStamp, slide: slides.indexOf(slide) }
      if (event.pointerId !== undefined) root.setPointerCapture?.(event.pointerId)
    }
    const matches = event => drag && (drag.id === undefined || event.pointerId === undefined || event.pointerId === drag.id)
    function hover(event) {
      if (exiting.current || (drag && !matches(event))) return
      const box = root.getBoundingClientRect()
      if (!box.width || !box.height) return
      if (!reducedEffects() && !animation && !wheelTimer) {
        root.style.setProperty('--rn-x', String(clamp(2 * (event.clientX - box.left) / box.width - 1)))
        root.style.setProperty('--rn-y', String(clamp(2 * (event.clientY - box.top) / box.height - 1)))
      }
      if (!drag) return
      const dx = event.clientX - drag.x
      if (!drag.moving && (Math.abs(dx) < 5 || Math.abs(dx) <= Math.abs(event.clientY - drag.y))) return
      if (!drag.moving) {
        stop()
        speed = 0
        drag.moving = true
        drag.origin = position
        root.dataset.dragging = ''
      }
      // Measure velocity and displacement in the same slide units, including the first frame before layout.
      const stride = root.clientWidth ? step : box.width
      const dt = event.timeStamp - drag.time
      if (dt > 0) speed += ((drag.last - event.clientX) * 1000 / stride / dt - speed) * (1 - Math.exp(-dt / 55))
      drag.last = event.clientX
      drag.time = event.timeStamp
      const drift = dx / stride
      root.style.setProperty('--rn-drag', String(drift))
      position = drag.origin - drift
      if (count === 2) position = Math.max(0, Math.min(1, position))
      if (!reducedEffects()) paint()
    }
    function end(event) {
      if (!matches(event)) return
      const held = drag
      drag = null
      delete root.dataset.dragging
      root.style.removeProperty('--rn-drag')
      reset()
      if (event.pointerId !== undefined && root.hasPointerCapture?.(event.pointerId)) root.releasePointerCapture(event.pointerId)
      if (exiting.current) return
      if (event.type !== 'pointerup') {
        if (held.moving) settle(Math.round(position))
        return
      }
      const dx = event.clientX - held.x
      if (!held.moving) {
        if (Math.abs(dx) > 36 && Math.abs(dx) > Math.abs(event.clientY - held.y) * 1.2) settle(target - Math.sign(dx))
        else if (held.slide >= 0 && Math.abs(dx) < 5) settle(Math.round(position + deltaTo(held.slide)))
        return
      }
      speed = clamp(speed / 5) * 5 * Math.exp(-(event.timeStamp - held.time) / 75)
      let next = Math.round(position + speed * .14)
      if (next === Math.round(held.origin) && Math.abs(position - held.origin) > .18) next -= Math.sign(dx)
      settle(next)
    }
    function wheel(event) {
      if (exiting.current || count < 2 || drag || event.ctrlKey || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return
      event.preventDefault()
      stop()
      reset()
      speed = 0
      position += event.deltaX * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? step : 1) / step
      if (count === 2) position = Math.max(0, Math.min(1, position))
      if (!reducedEffects()) paint()
      wheelTimer = setTimeout(() => settle(Math.round(position)), 110)
    }
    function leave() { if (!drag) reset() }
    const handlers = { pointerdown: down, pointermove: hover, pointerleave: leave, pointercancel: end, lostpointercapture: end, pointerup: end, wheel }
    control.current = { move: delta => { reset(); settle(target + delta) } }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    observer?.observe(root)
    window.addEventListener('resize', measure)
    for (const [name, fn] of Object.entries(handlers)) root.addEventListener(name, fn, { passive: false })
    return () => {
      stop()
      control.current = null
      observer?.disconnect()
      window.removeEventListener('resize', measure)
      for (const [name, fn] of Object.entries(handlers)) root.removeEventListener(name, fn)
    }
  }, [count, ids])
  return { ref, index: Math.min(index, count - 1), move }
}
