import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { isHtmlFile, isMediaFile } from '../../../ds-bot/src/client/chat-file.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { CopyIcon, FileIcon, FolderIcon, GlobeIcon } from '../../../ds-bot/src/client/icons.js'
import { stepMenuFocus, viewBottom } from '../../../ds-bot/src/client/motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { writeClipboard } from './primitives.js'

export function ChatFileMenu({ actions }) {
  const [menu, setMenu] = useState(null)
  const ref = useRef(null)
  const nativeAction = globalThis.window?.dsBotApp?.chatFileAction
  const close = () => {
    setMenu(null)
    if (menu?.trigger.isConnected) menu.trigger.focus()
  }
  useEscape(close, menu !== null, { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    const show = (event) => {
      const card = event.target.closest?.('[data-dsb-chat-file]')
      if (!card) return
      const path = card.getAttribute('data-dsb-chat-file')
      const sessionId = card.getAttribute('data-dsb-chat-file-session')
      const seq = card.getAttribute('data-dsb-chat-file-seq')
      const index = card.getAttribute('data-dsb-chat-file-index')
      const trigger = card.matches('button') ? card : card.querySelector('[data-dsb-chat-file-open]')
      if (!trigger) return
      event.preventDefault()
      const box = trigger.getBoundingClientRect()
      setMenu({
        trigger, isDir: card.hasAttribute('data-dsb-chat-file-dir'),
        x: event.clientX || box.left, y: event.clientY || box.bottom,
        target: { path, sessionId, ...(seq !== null && index !== null ? { seq: Number(seq), index: Number(index) } : {}) },
      })
    }
    document.addEventListener('contextmenu', show)
    return () => document.removeEventListener('contextmenu', show)
  }, [])

  useEffect(() => {
    if (!menu) return undefined
    const down = event => { if (!ref.current?.contains(event.target)) setMenu(null) }
    const keydown = event => stepMenuFocus(ref.current, event, menu.trigger)
    window.addEventListener('pointerdown', down)
    window.addEventListener('keydown', keydown, true)
    return () => {
      window.removeEventListener('pointerdown', down)
      window.removeEventListener('keydown', keydown, true)
    }
  }, [menu])

  useLayoutEffect(() => {
    const el = ref.current
    if (!menu || !el) return
    const box = el.getBoundingClientRect()
    el.style.left = `${Math.max(8, Math.min(menu.x, window.innerWidth - box.width - 8))}px`
    el.style.top = `${Math.max(8, Math.min(menu.y, viewBottom() - box.height - 8))}px`
    el.querySelector('[role="menuitem"]')?.focus()
  }, [menu])

  if (!menu) return null
  const { target, isDir, trigger } = menu
  const canOpenNative = nativeAction && target.sessionId
  const html = canOpenNative && !isDir && isHtmlFile(target.path)
  const media = canOpenNative && !isDir && isMediaFile(target.path)
  const run = (action) => {
    close()
    void Promise.resolve().then(action).catch(error => actions.reportError(error, 'chat-file'))
  }
  const items = [
    html ? [t('Open in default browser'), GlobeIcon, async () => {
      const result = await nativeAction('browser', target)
      if (result?.preview === true) return actions.openFile({ ...target, fromChat: false })
    }]
      : [media ? t('Open in default app') : t('Open'), FileIcon, () => trigger.click()],
    canOpenNative && [t('Show in folder'), FolderIcon, () => nativeAction('reveal', target)],
    [t('Copy path'), CopyIcon, () => writeClipboard(target.path)],
  ].filter(Boolean)
  return createPortal(h('div', { ref, className: 'bt-menu', role: 'menu', 'aria-label': target.path },
    items.map(([label, Icon, action]) => h('button', {
      key: label, type: 'button', role: 'menuitem', className: 'bt-menu-item', onClick: () => run(action),
    }, h(Icon), h('span', { className: 'bt-menu-label' }, label)))), document.body)
}
