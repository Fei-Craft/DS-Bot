// The strip that lets a full-window pane move the window. It has to be a real child element: an
// app-region declared on a pseudo-element is not counted as a drag area, and one declared on the
// pane itself loses to the host's `body > :not(#root){no-drag}` rule (an ID in :not() outweighs any
// class selector), so the pane carries a child instead and the host rule never matches it.
import { createElement as h } from 'react'

export function CaptionDrag() {
  return h('div', { className: 'bt-caption-drag', 'aria-hidden': 'true' })
}
