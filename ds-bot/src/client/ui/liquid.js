// Liquid surface carrier (`LiquidSurface`, `LIQUID_CSS`): one pane of glass that changes
// size with what it holds. Its width, height and corner each run their own spring, so a
// change pours from one shape into the next instead of scaling a picture of it. The
// content is laid out once at its final width and the glass opens over it; one element of
// it (`follow`) can keep the pane's own width all the way, so it never leaves the glass.
//
// Where the browser can bend a backdrop (Chromium, full effects, not Windows), the rim
// refracts what is behind it through a displacement map drawn for the pane's own size;
// elsewhere it is the app's frosted glass, and with reduced effects a plain card.
import { createElement as h, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { SPRING_SHAPE, SPRING_STRETCH, liveSprings, reducedEffects, reducedMotion } from '../motion.js'

// How far the rim bends light in, and how strongly, in px.
const RIM = 22
const BEND = 46
// Maps are drawn at half size: the bend is smooth, so the missing pixels do not show.
const MAP_SCALE = 0.5

const canRefract = () => {
  if (typeof document === 'undefined' || typeof navigator === 'undefined') return false
  if (document.body?.dataset?.btOs === 'windows' || reducedEffects()) return false
  // Safari and Firefox accept url() in backdrop-filter but draw nothing for it.
  return (navigator.userAgentData?.brands ?? []).some(brand => brand.brand === 'Chromium')
}

// The map of one pane: red and green say how far each pixel looks sideways and up. The
// middle is flat (128, 128); toward the rim it looks inward along the edge's normal.
export function drawRimMap(width, height, radius, rim = RIM) {
  const w = Math.max(2, Math.round(width * MAP_SCALE))
  const h2 = Math.max(2, Math.round(height * MAP_SCALE))
  const r = Math.min(radius, width / 2, height / 2) * MAP_SCALE
  const depth = Math.max(1, rim * MAP_SCALE)
  const data = new Uint8ClampedArray(w * h2 * 4)
  for (let y = 0; y < h2; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const px = x + 0.5 - w / 2
      const py = y + 0.5 - h2 / 2
      const qx = Math.abs(px) - (w / 2 - r)
      const qy = Math.abs(py) - (h2 / 2 - r)
      const corner = Math.hypot(Math.max(qx, 0), Math.max(qy, 0))
      const inside = r - corner - Math.min(Math.max(qx, qy), 0)
      let nx = 0
      let ny = 0
      if (qx > 0 && qy > 0) { nx = (qx / (corner || 1)) * Math.sign(px); ny = (qy / (corner || 1)) * Math.sign(py) }
      else if (qx > qy) nx = Math.sign(px)
      else ny = Math.sign(py)
      const near = Math.min(1, Math.max(0, 1 - inside / depth))
      const pull = near * near
      const at = (y * w + x) * 4
      data[at] = 128 - nx * pull * 127
      data[at + 1] = 128 - ny * pull * 127
      data[at + 2] = 128
      data[at + 3] = 255
    }
  }
  return { width: w, height: h2, data }
}

function mapUrl(width, height, radius) {
  const map = drawRimMap(width, height, radius)
  const canvas = document.createElement('canvas')
  canvas.width = map.width
  canvas.height = map.height
  const context = canvas.getContext('2d')
  if (!context) return undefined
  context.putImageData(new ImageData(map.data, map.width, map.height), 0, 0)
  return canvas.toDataURL('image/png')
}

/**
 * @param {object} props
 * @param {number} props.width - the content's width at rest; the height follows the content
 * @param {number} props.radius - the corner at rest
 * @param {number} [props.height] - a fixed height, for a shape that is not the content's own
 * @param {number} [props.y] - how far the pane has moved down from its place
 * @param {{ current: HTMLElement | null }} [props.follow] - an element inside that stays as wide as the pane while it moves
 * @param {boolean} [props.plain] - no bent rim: on a pane this large it would cost a frame and show nothing
 */
export function LiquidSurface({ width, height, radius, y = 0, follow, plain = false, className = '', children, ...rest }) {
  const id = `bt-liquid-${useId().replace(/[^\w-]/g, '')}`
  const pane = useRef(null)
  const inner = useRef(null)
  const image = useRef(null)
  const [refract] = useState(canRefract)
  const aim = useRef({ width, height, radius, y })
  aim.current = { width, height, radius, y }
  const bends = refract && !plain
  const bending = useRef(bends)
  bending.current = bends
  const wide = useRef(0)
  const springs = useRef(null)
  const lead = () => {
    const node = follow?.current
    if (!node || wide.current === 0) return
    node.style.width = `${wide.current}px`
    node.style.marginLeft = `${-wide.current / 2}px`
  }
  if (springs.current === null) {
    let drawn = ''
    const redraw = ({ w, h: tall, r }) => {
      const key = `${Math.round(w)}x${Math.round(tall)}/${Math.round(r)}`
      if (key === drawn || !image.current) return
      drawn = key
      const url = mapUrl(w, tall, r)
      if (url) image.current.setAttribute('href', url)
    }
    springs.current = liveSprings((now, moving) => {
      const node = pane.current
      if (!node) return
      // Springs may dip under zero on the way to a small shape; a box cannot.
      const w = Math.max(1, now.w)
      const tall = Math.max(1, now.h)
      // The pane is out of the page's flow and contains its own layout, so a size per frame
      // costs this box alone. A clip or a scale would cut or smear the rim and the shadow.
      node.style.width = `${w}px`
      node.style.height = `${tall}px`
      node.style.setProperty('--bt-liquid-corner', `${Math.min(now.r, w / 2, tall / 2)}px`)
      wide.current = w
      lead()
      // On the way its own `translate`, so the pop's `scale` grows the pane in place and not
      // its offset. At rest a plain offset: a transform would trap what the content fixes to
      // the window, like a menu.
      if (node.hasAttribute('data-moving') !== moving) node.toggleAttribute('data-moving', moving)
      node.style.translate = moving ? `-50% ${now.y}px` : 'none'
      node.style.left = moving ? '50%' : `calc(50% - ${w / 2}px)`
      node.style.top = moving ? '0' : `${now.y}px`
      if (image.current && bending.current) {
        // On the way the last map stretches with the pane; at rest it is drawn for it.
        image.current.setAttribute('width', String(w))
        image.current.setAttribute('height', String(tall))
        if (!moving) redraw({ w, h: tall, r: now.r })
      }
    })
  }
  const pour = (jump = false) => {
    const content = inner.current
    if (!content) return
    const { width: w, height: fixed, radius: r, y: top } = aim.current
    const tall = fixed ?? content.offsetHeight
    if (tall === 0 && fixed === undefined) return
    const before = springs.current.target()
    if (before && before.w === w && before.h === tall && before.r === r && before.y === top) return
    // Width leads loosely and height follows: the pane spreads first, then fills.
    springs.current.set({ w, h: tall, r, y: top }, { w: SPRING_STRETCH, h: SPRING_SHAPE, r: SPRING_SHAPE, y: SPRING_SHAPE }, jump || before === null || reducedMotion() || reducedEffects())
  }
  useLayoutEffect(() => { pour() }, [width, height, radius, y])
  // The element that follows can be a new one on any render.
  useLayoutEffect(lead)
  useEffect(() => {
    const content = inner.current
    if (!content || typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(() => pour())
    observer.observe(content)
    return () => observer.disconnect()
  }, [])
  useEffect(() => () => springs.current.stop(), [])
  return h('div', {
    ...rest,
    ref: pane,
    className: className ? `bt-liquid ${className}` : 'bt-liquid',
    'data-refract': bends ? '' : undefined,
    style: bends ? { '--bt-liquid-bend': `url(#${id})` } : undefined,
  },
  refract ? h('svg', { className: 'bt-liquid-defs', width: 0, height: 0, 'aria-hidden': true },
    h('filter', { id, x: 0, y: 0, width: '100%', height: '100%', colorInterpolationFilters: 'sRGB', primitiveUnits: 'userSpaceOnUse' },
      h('feImage', { ref: image, x: 0, y: 0, width, height: height ?? 64, preserveAspectRatio: 'none', result: 'rim' }),
      h('feDisplacementMap', { in: 'SourceGraphic', in2: 'rim', scale: BEND, xChannelSelector: 'R', yChannelSelector: 'G' }))) : null,
  h('span', { className: 'bt-liquid-glass', 'aria-hidden': true }),
  h('div', { className: 'bt-liquid-clip' },
    h('div', { ref: inner, className: 'bt-liquid-in', style: { width, marginLeft: -width / 2 } }, children)),
  h('span', { className: 'bt-liquid-rim', 'aria-hidden': true }))
}

// The corner is registered as not inherited: an inherited variable would restyle everything
// the pane holds, each frame.
export const LIQUID_CSS = `
@property --bt-liquid-corner{syntax:"<length>";inherits:false;initial-value:24px}
.bt-liquid{--bt-liquid-bend:opacity(1);--bt-liquid-corner:24px;position:absolute;left:50%;top:0;border-radius:var(--bt-liquid-corner);color:var(--bt-ink);box-shadow:var(--bt-island-shadow)}
.bt-liquid[data-moving]{contain:layout;will-change:width,height,translate}
.bt-liquid[data-moving] .bt-liquid-in{will-change:transform}
.bt-liquid-defs{position:absolute}
.bt-liquid-glass,.bt-liquid-rim,.bt-liquid-clip{position:absolute;inset:0;border-radius:inherit}
.bt-liquid-glass{background:color-mix(in srgb,var(--bt-main) 72%,transparent);-webkit-backdrop-filter:blur(22px) saturate(180%);backdrop-filter:blur(22px) saturate(180%)}
.bt-liquid[data-refract] .bt-liquid-glass{background:color-mix(in srgb,var(--bt-main) 56%,transparent);-webkit-backdrop-filter:blur(5px) var(--bt-liquid-bend) saturate(190%);backdrop-filter:blur(5px) var(--bt-liquid-bend) saturate(190%)}
/* Not hidden: while the pane is smaller than its content, bringing something into view
   would scroll the content off its place. */
.bt-liquid-clip{overflow:clip}
.bt-liquid-in{position:absolute;left:50%;top:0}
.bt-liquid-rim{pointer-events:none;border:.5px solid var(--bt-island-rim);box-shadow:inset 0 1px 1px var(--bt-island-rim),inset 0 -1px 1px var(--bt-island-rim),inset 0 0 14px color-mix(in srgb,var(--bt-island-rim) 40%,transparent)}
/* As strong as the bent rim's rule: the effects can be turned down while the pane is open. */
body:is([data-bt-effects=reduced],[data-bt-effects=off],[data-bt-os=windows]) .bt-liquid .bt-liquid-glass{background:var(--bt-main);-webkit-backdrop-filter:none;backdrop-filter:none}
body:is([data-bt-effects=reduced],[data-bt-effects=off],[data-bt-os=windows]) .bt-liquid-rim{background:none;border-color:var(--bt-line-2);opacity:1}
`
