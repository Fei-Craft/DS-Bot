import { SPRINGS } from '../shared/motion-springs.js'

// A damped spring (mass 1) sampled into a CSS linear() easing, for WAAPI glides
// and CSS transitions alike.
export function springEasing(stiffness, damping) {
  const w0 = Math.sqrt(stiffness)
  const zeta = damping / (2 * w0)
  const at = (t) => {
    if (zeta >= 1) return 1 - (1 + w0 * t) * Math.exp(-w0 * t)
    const wd = w0 * Math.sqrt(1 - zeta * zeta)
    return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + (zeta * w0 / wd) * Math.sin(wd * t))
  }
  let end = 0.05
  while (end < 2 && Math.abs(1 - at(end)) > 0.001) end += 0.01
  const points = Array.from({ length: 25 }, (_, index) => (index === 24 ? 1 : at(end * index / 24)).toFixed(4))
  // `progress(ms)` is the same curve for a glide a script drives frame by frame, one
  // that follows a target moving as it goes; it reads 1 once `duration` has passed.
  const duration = Math.round(end * 1000)
  const progress = ms => (ms >= duration ? 1 : ms <= 0 ? 0 : at(ms / 1000))
  return { duration, easing: `linear(${points.join(',')})`, stiffness, damping, progress }
}

// The spring physics themselves are shared with the phone in shared/motion-springs.js;
// these are the same numbers sampled into CSS easings.
export const SPRING_SHAPE = springEasing(SPRINGS.shape.stiffness, SPRINGS.shape.damping)
export const SPRING_TAP = springEasing(SPRINGS.tap.stiffness, SPRINGS.tap.damping)
// Rows of a list move to new places on ω=22, ζ=0.8.
export const SPRING_LIST = springEasing(SPRINGS.list.stiffness, SPRINGS.list.damping)
// A looser spring (ω≈18, ζ≈0.56) that overshoots a little, for a surface that stretches
// open, and a quicker one for a mark that pops in.
export const SPRING_STRETCH = springEasing(SPRINGS.stretch.stiffness, SPRINGS.stretch.damping)
export const SPRING_POP = springEasing(SPRINGS.pop.stiffness, SPRINGS.pop.damping)
// A thumb's two edges: the one in front runs the fast spring (ω=28), the one behind
// the slower one (ω=17), so the thumb stretches into the move and settles behind it
// within about a quarter second.
export const SPRING_LEAD = springEasing(SPRINGS.lead.stiffness, SPRINGS.lead.damping)
export const SPRING_TRAIL = springEasing(SPRINGS.trail.stiffness, SPRINGS.trail.damping)
// Critically damped layout glide (ω≈31.6, ζ=1) for sidebar row reordering.
export const SPRING_GLIDE = springEasing(SPRINGS.glide.stiffness, SPRINGS.glide.damping)
// Critically damped pane slide (ω=28, ζ=1, zero overshoot) for bounded edge surfaces
// like the left sidebar and conversation margins (#2412).
export const SPRING_SLIDE = springEasing(SPRINGS.slide.stiffness, SPRINGS.slide.damping)
// A highlight that follows the keyboard and pointer down a list shares SPRING_SLIDE
// (ω=28, ζ=1): critically damped so equal-height rows glide without stretching or
// layout height writes, and paced so multi-row moves stay under one row per 60Hz frame
// without stroboscopic gaps.
export const QUICK_EDGES = { lead: SPRING_SLIDE, trail: SPRING_SLIDE }

export const spring = (curve, ...properties) => properties.map(property => `${property} ${curve.duration}ms ${curve.easing}`).join(',')

// Springs stepped once per frame. A new target keeps the current velocity, so a thumb
// or pane sent somewhere else mid-move turns smoothly instead of starting over. Each
// frame covers the whole time since the last one, like a CSS transition, so a busy
// page delays the move instead of slowing it down.
export function liveSprings(apply) {
  const values = new Map()
  const current = {}
  let frame = 0
  let last = 0
  let fresh = false
  const cancel = () => {
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    frame = 0
    fresh = false
  }
  const step = (now) => {
    const stamp = Number.isFinite(now) ? now : performance.now()
    const elapsed = (stamp - last) / 1000
    // Chromium's rAF timestamp is the VSync start time, which can predate the input
    // event's performance.now(); avoid stalling the first frame at 1ms when starting from rest.
    const dt = Math.min(0.5, fresh && elapsed < 0.004 ? 1 / 60 : Math.max(0.001, elapsed))
    fresh = false
    last = stamp
    const steps = Math.ceil(dt * 240)
    const h = dt / steps
    let moving = false
    for (const [key, value] of values) {
      for (let index = 0; index < steps; index += 1) {
        value.v += (-value.k * (value.x - value.to) - value.c * value.v) * h
        value.x += value.v * h
      }
      if (Math.abs(value.x - value.to) < 0.05 && Math.abs(value.v) < 1) { value.x = value.to; value.v = 0 } else moving = true
      current[key] = value.x
    }
    frame = moving ? requestAnimationFrame(step) : 0
    apply(current, moving)
  }
  return {
    target: () => {
      if (!values.size) return null
      const out = {}
      for (const [key, value] of values) out[key] = value.to
      return out
    },
    current: () => (values.size ? { ...current } : null),
    isRunning: () => frame !== 0,
    seed(initial) {
      cancel()
      for (const [key, x] of Object.entries(initial)) {
        const value = values.get(key)
        if (value) { value.x = x; value.v = 0; value.to = x }
        else values.set(key, { x, v: 0, to: x, k: 0, c: 0 })
        current[key] = x
      }
    },
    set(targets, curves, jump) {
      const immediate = jump || typeof requestAnimationFrame !== 'function'
      for (const [key, to] of Object.entries(targets)) {
        const value = values.get(key)
        const { stiffness: k, damping: c } = curves[key]
        if (!value || immediate) { values.set(key, { x: to, v: 0, to, k, c }); current[key] = to }
        else Object.assign(value, { to, k, c })
      }
      if (immediate) { cancel(); apply(current, false); return }
      if (!frame) { fresh = true; last = performance.now(); frame = requestAnimationFrame(step) }
    },
    reset: () => { values.clear(); for (const key of Object.keys(current)) delete current[key]; cancel() },
    stop: cancel,
  }
}
