// The engine badge next to an abot's name: the agent's own logo, small; a
// monogram only for agents that have none here.
import { createElement as h } from 'react'
import { inkFill, isHex, luminance } from './inks.js'
import { badgeLabelGraphemes, badgeOf, logoOf } from './agent-routes.js'

const badgeColor = (hex) => {
  const full = `#${String(hex ?? '').replace(/^#/, '')}`
  return isHex(full) && luminance(full) < 0.05 ? 'var(--bt-ink, currentColor)' : full
}

export function AgentBadge({ engine, badgeLabel, size = 15, className = 'bt-agent-badge' }) {
  const logo = logoOf(engine)
  const style = { flexShrink: 0, marginLeft: className === 'bt-agent-badge' ? 4 : undefined, verticalAlign: -2 }
  if (logo?.kind === 'image') {
    return h('img', { src: logo.src, width: size, height: size, alt: '', title: logo.title, className, style: { ...style, borderRadius: 4 } })
  }
  if (logo?.kind === 'path') {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', className, role: 'img', 'aria-label': logo.title, style: { ...style, color: badgeColor(logo.hex) } },
      h('title', null, logo.title), h('path', { d: logo.d, fill: 'currentColor' }))
  }
  const badge = badgeOf(engine)
  if (badge === undefined) return null
  const [glyph, ink] = badge
  const viewWidth = badgeLabel ? Math.max(20, Array.from(badgeLabelGraphemes(badgeLabel)).length * 11 + 6) : 20
  const width = size * viewWidth / 20
  return h('svg', {
    width, height: size, viewBox: `0 0 ${viewWidth} 20`, className,
    role: badgeLabel ? 'img' : undefined, 'aria-label': badgeLabel || undefined, 'aria-hidden': !badgeLabel || undefined,
    style: { ...style, color: inkFill(ink), ...(badgeLabel ? { width, height: size, boxShadow: 'none', background: 'transparent', filter: 'none' } : {}) },
  },
    h('rect', { x: 1, y: 1, width: viewWidth - 2, height: 18, rx: 5, fill: 'currentColor', fillOpacity: 0.16, stroke: 'currentColor', strokeWidth: 1.4 }),
    h('text', { x: viewWidth / 2, y: 13.6, textAnchor: 'middle', fontSize: badgeLabel ? 10.5 : 7.5, fontWeight: 700, fill: 'currentColor' }, badgeLabel || glyph))
}
