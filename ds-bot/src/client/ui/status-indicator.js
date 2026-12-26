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
export function StatusIndicator({ state = 'muted', size = 'sm', label, decorative = false, className = '' }) {
  const safeState = Object.hasOwn(GLYPHS, state) ? state : 'muted'
  return h('span', {
    className: className || 'bt-status-ind',
    'data-status-ind': '',
    'data-state': safeState,
    'data-size': size === 'md' ? 'md' : 'sm',
    ...(decorative || !label ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label }),
  }, h('svg', SVG_PROPS, ...GLYPHS[safeState].map(([tag, props], key) => h(tag, { key, ...props }))))
}

export const STATUS_INDICATOR_CSS = `
:where([data-status-ind]){flex:none;display:inline-flex;align-items:center;justify-content:center;line-height:0;box-sizing:border-box;color:var(--bt-ink-2)}
:where([data-status-ind][data-size=sm]){width:10px;height:10px}
:where([data-status-ind][data-size=md]){width:12px;height:12px}
:where([data-status-ind] svg){display:block;width:100%;height:100%;overflow:visible}
:where([data-status-ind][data-state=working]),:where([data-status-ind][data-state=unread]){color:color-mix(in srgb,var(--bt-accent) 80%,var(--bt-ink))}
:where(body[data-ds-dark-theme] [data-status-ind][data-state=working]),:where(body[data-ds-dark-theme] [data-status-ind][data-state=unread]){color:var(--bt-accent)}
:where([data-status-ind][data-state=alert]){color:var(--bt-warn)}
:where([data-status-ind][data-state=error]){color:var(--bt-danger)}
:where([data-status-ind][data-state=ok]){color:color-mix(in srgb,var(--bt-green) 62%,var(--bt-ink))}
:where(body[data-ds-dark-theme] [data-status-ind][data-state=ok]){color:var(--bt-green)}
:where([data-status-ind][data-state=muted]){color:var(--bt-ink-2)}
:where([data-status-ind][data-state=working] svg){animation:bt-status-spin 1.1s linear infinite}
@keyframes bt-status-spin{to{transform:rotate(360deg)}}
:where(body[data-bt-effects=reduced] [data-status-ind][data-state=working] svg),:where(body[data-bt-effects=off] [data-status-ind][data-state=working] svg){animation:none}
@media (prefers-reduced-motion:reduce){:where([data-status-ind][data-state=working] svg){animation:none}}
`
