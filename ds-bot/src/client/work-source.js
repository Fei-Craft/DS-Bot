import { createElement as h } from 'react'
import { t } from './i18n.js'
import { ChevronRightIcon } from './icons.js'
import { BotAvatar } from './mark.js'
import { inkFill } from '../shared/inks.js'

/**
 * The Worker's own face: its Bot's character in the Worker's color. It sits in a tile,
 * as an icon does, since only a Bot of the team stands free.
 */
export const WorkerFace = ({ id, look, size, state, badge = false }) => h('span', {
  className: 'bt-wk-face', style: { width: size, height: size, '--bt-wk-ink': inkFill(look.color) }, 'aria-hidden': badge ? undefined : true,
}, h(BotAvatar, { bot: { id, avatar: { shape: look.shape }, color: look.color }, size: Math.round(size * .76), state, badge, live: false }))

/** Which piece of work a card in the chat speaks for, and the way to it. */
export function WorkSource({ title, onOpen }) {
  const text = h('span', { className: 'bt-from-text' }, t('From “{title}”', { title }))
  return onOpen
    ? h('button', { type: 'button', className: 'bt-from', title: t('View details'), onClick: onOpen }, text, h(ChevronRightIcon))
    : h('div', { className: 'bt-from' }, text)
}
