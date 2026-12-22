// On-demand icons imported only by lazy desktop surfaces (Settings, Computer Use,
// Text Annotation, Voice, Model Editor). Kept out of `icons.js` so `ds-bot-core`
// does not load these SVG paths during cold start.
import { createElement as h } from 'react'
import { ChatsIcon, CompassIcon, GaugeIcon, GearIcon, PaletteIcon, PeopleIcon, SendIcon } from './icons.js'

const lineIcon = (paths, className) => function LineIcon() {
  return h('svg', { className, width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    paths.map((item, index) => (Array.isArray(item)
      ? h('path', { key: index, d: item[0], className: item[1] })
      : h('path', { key: index, d: item }))))
}

// Six dots: a handle that drags a row to a new place.
export function GripIcon() {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'currentColor', 'aria-hidden': true },
    [[7.5, 5], [12.5, 5], [7.5, 10], [12.5, 10], [7.5, 15], [12.5, 15]].map(([cx, cy]) => h('circle', { key: `${cx}-${cy}`, cx, cy, r: 1.25 })))
}
export const PhoneIcon = lineIcon(['M7 2.5h6A1.5 1.5 0 0 1 14.5 4v12a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 16V4A1.5 1.5 0 0 1 7 2.5z', 'M9 15h2'])
// Opening double quotation mark: quote / annotate excerpts.
export function QuoteIcon({ size = 14 } = {}) {
  return h('svg', { width: size, height: size, viewBox: '0 0 20 20', fill: 'currentColor', 'aria-hidden': true },
    h('path', { d: 'M8.4 6.2c-2.2 1-3.5 2.7-3.6 5h1.8A1.9 1.9 0 0 1 8.5 13v1.1A1.9 1.9 0 0 1 6.6 16H5.4a2.4 2.4 0 0 1-2.4-2.4v-.8c0-3.7 1.8-6.4 4.8-7.8l.6 1.2zm7.2 0c-2.2 1-3.5 2.7-3.6 5h1.8a1.9 1.9 0 0 1 1.9 1.9v1.1a1.9 1.9 0 0 1-1.9 1.9h-1.2a2.4 2.4 0 0 1-2.4-2.4v-.8c0-3.7 1.8-6.4 4.8-7.8l.6 1.2z' }))
}
export const MicOffIcon = lineIcon(['M3 3l14 14', 'M7.5 7.5V5.5a2.5 2.5 0 0 1 5 0v4.2', 'M12.5 11.8a2.5 2.5 0 0 1-4.8-.6', 'M4.5 9.5a5.5 5.5 0 0 0 8.2 4.8', 'M15.2 11.1c.2-.5.3-1 .3-1.6', 'M10 15v2.5'])
// Dedicated Computer Use emblem: a display frame with an active pointer cursor entering the corner.
export function ComputerUseIcon() {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true },
    h('path', {
      d: 'M9 14.5H4A1.5 1.5 0 0 1 2.5 13V5.5A1.5 1.5 0 0 1 4 4h12a1.5 1.5 0 0 1 1.5 1.5V9',
      stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
    }),
    h('path', {
      d: 'M6.5 17h3.5M8.25 14.5V17',
      stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
    }),
    h('path', {
      d: 'M12.2 10.2l5.6 3.2-2.45.65-1.1 2.35-2.05-6.2z',
      fill: 'currentColor', stroke: 'currentColor', strokeWidth: 0.75, strokeLinejoin: 'round',
    }))
}
export const ApiIcon = lineIcon(['M7 6.5L3.5 10 7 13.5', 'M13 6.5L16.5 10 13 13.5', 'M11 4.5L9 15.5'])
export const SETTINGS_ICONS = { guide: CompassIcon, general: GearIcon, appearance: PaletteIcon, bots: PeopleIcon, groups: ChatsIcon, im: SendIcon, usage: GaugeIcon }
export function OverviewIcon() {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
    h('rect', { x: 3, y: 3, width: 6, height: 6, rx: 1.8 }), h('rect', { x: 11, y: 3, width: 6, height: 6, rx: 1.8 }),
    h('rect', { x: 3, y: 11, width: 6, height: 6, rx: 1.8 }), h('rect', { x: 11, y: 11, width: 6, height: 6, rx: 1.8 }))
}
