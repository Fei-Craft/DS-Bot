// Shared collapsible "Technical details" disclosure for approval and secret cards.
// Enforces the >=28x28 hit target (ui-standard.md §5).
// - Uncontrolled (no `open` prop): uses pure native `<details>`/`<summary>` with zero JS double-control.
// - Controlled (`open` boolean): uses `<button aria-expanded aria-controls>` for programmatic open/close.
import { createElement as h, useId } from 'react'
import { t } from './i18n.js'
import { ChevronRightIcon } from './icons.js'
import { Collapse } from './ui/collapse.js'
import { SPRING_SLIDE, spring } from './springs.js'

export function TechnicalDetails({
  label = t('Technical details'),
  open,
  onToggle = null,
  className = '',
  children,
}) {
  const panelId = useId()
  const rootClass = ['bt-tech', className].filter(Boolean).join(' ')
  if (typeof open === 'boolean') {
    return h('div', { className: rootClass },
      h('button', {
        type: 'button',
        className: 'bt-tech-toggle',
        'aria-expanded': open,
        'aria-controls': open ? panelId : undefined,
        'data-open': open ? '' : undefined,
        onClick: () => onToggle?.(!open),
      },
      h('span', { className: 'bt-tech-chev', 'aria-hidden': true }, h(ChevronRightIcon)),
      label),
      h(Collapse, { open, className: 'bt-tech-collapse' },
        open ? h('div', { id: panelId, className: 'bt-tech-panel' }, children) : null))
  }
  return h('details', { className: rootClass },
    h('summary', { className: 'bt-tech-toggle' },
      h('span', { className: 'bt-tech-chev', 'aria-hidden': true }, h(ChevronRightIcon)),
      label),
    h('div', { className: 'bt-tech-panel' }, children))
}

export const TECH_DETAILS_CSS = `
.bt-tech{display:block}
div.bt-tech{display:flex;flex-direction:column;align-items:flex-start}
.bt-tech-collapse{width:100%}
.bt-tech-toggle{display:inline-flex;align-items:center;gap:4px;min-height:28px;min-width:28px;padding:4px 6px;margin-left:-6px;border:0;border-radius:6px;background:none;color:var(--bt-ink-3);font:inherit;font-size:12px;line-height:17px;font-weight:500;cursor:pointer;list-style:none;transition:color .12s ease,background-color .12s ease}
.bt-tech-toggle::-webkit-details-marker{display:none}
.bt-tech-toggle:hover{color:var(--bt-ink-2);background:var(--bt-hover)}
.bt-tech-toggle:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-tech-chev{display:inline-flex;align-items:center;transition:${spring(SPRING_SLIDE, 'transform')}}
.bt-tech-chev svg{width:13px;height:13px}
.bt-tech[open]>.bt-tech-toggle .bt-tech-chev,.bt-tech-toggle[data-open] .bt-tech-chev{transform:rotate(90deg)}
.bt-tech-panel{display:flex;flex-direction:column;gap:4px;width:100%;margin-top:6px;box-sizing:border-box;padding:8px 10px;border-radius:8px;background:var(--bt-main);box-shadow:inset 0 0 0 1px var(--bt-line);font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-tech-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.bt-tech-label{color:var(--bt-ink-3)}
.bt-tech-code{font-family:var(--bt-mono);font-size:11px;padding:1px 5px;border-radius:4px;background:var(--bt-hover);color:var(--bt-ink)}
body[data-bt-effects=off] .bt-tech-toggle,body[data-bt-effects=off] .bt-tech-chev{transition:none}
@media (prefers-reduced-motion:reduce){.bt-tech-toggle,.bt-tech-chev{transition:none}}
`
