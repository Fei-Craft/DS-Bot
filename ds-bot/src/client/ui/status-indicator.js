// Accessible status glyph pairing distinct SVG shapes with >=3:1 contrast colors.
// Kept in a leaf module so eager surfaces (sidebar, transcript rows) do not pull
// form controls or select-menu into the first-load desktop bundle.
import { createElement as h } from 'react'

const SVG_PROPS = {
  viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4,
  strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: 'false',
}
const DOT_PROPS = { fill: 'currentColor', stroke: 'none' }
const RING = ['circle', { cx: 6, cy: 6, r: 4.65 }]
const GLYPHS = {
  working: [
    ['circle', { cx: 6, cy: 6, r: 4.5, opacity: 0.28 }],
    ['path', { d: 'M6 1.5a4.5 4.5 0 0 1 4.5 4.5M6 10.5a4.5 4.5 0 0 1-4.5-4.5' }],
  ],
  alert: [
    ['path', { d: 'M5.28 1.85a.82.82 0 0 1 1.44 0l4.18 7.52a.82.82 0 0 1-.72 1.22H1.82a.82.82 0 0 1-.72-1.22zM6 4.4v2.6' }],
    ['circle', { cx: 6, cy: 8.7, r: 0.75, ...DOT_PROPS }],
  ],
  error: [RING, ['path', { d: 'M4.2 4.2 7.8 7.8M7.8 4.2 4.2 7.8' }]],
  unread: [RING, ['circle', { cx: 6, cy: 6, r: 2.25, ...DOT_PROPS }]],
  ok: [RING, ['path', { d: 'M3.7 6.15 5.25 7.7 8.4 4.5' }]],
  muted: [RING, ['path', { d: 'M3.8 6h4.4' }]],
}

// Pass `label` for standalone indicators (`role="img"`); pass `decorative` when the
// enclosing button already carries the status in its accessible name.
export function StatusIndicator({ state = 'muted', size = 'sm', label, decorative = false, className = '', ...rest }) {
  const safeState = Object.hasOwn(GLYPHS, state) ? state : 'muted'
  const effectiveLabel = label || rest['aria-label']
  const hasNativeName = Boolean(effectiveLabel || rest['aria-labelledby'])
  const ariaProps = decorative || !hasNativeName
    ? { role: undefined, 'aria-label': undefined, 'aria-labelledby': undefined, 'aria-hidden': true }
    : {
      role: rest.role ?? 'img',
      ...(effectiveLabel ? { 'aria-label': effectiveLabel } : {}),
    }
  return h('span', {
    ...rest,
    className: className || 'bt-status-ind',
    'data-status-ind': '',
    'data-state': safeState,
    'data-size': size === 'md' ? 'md' : 'sm',
    ...ariaProps,
  }, h('svg', SVG_PROPS, ...GLYPHS[safeState].map(([tag, props], key) => h(tag, { key, ...props }))))
}
