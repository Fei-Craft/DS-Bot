// The chat row an `open_canvas` / `open_reader` / `open_live_preview` call leaves:
// which file or localhost preview, and a button that opens it again. Everything it needs
// is in the call's own arguments and result, so a row from an earlier part draws the
// same, and a click reopens it with the host proving the target again.
import { createElement as h } from 'react'
import { CanvasIcon, LivePreviewIcon, ReaderIcon } from './side-app-icons.js'
import { descriptorFromResult } from './side-apps.js'
import { contentText } from './text.js'
import { t } from './i18n.js'
import { DeepViewRow } from './ui/deep-view.js'

const APPS = {
  open_canvas: { app: 'canvas', Icon: CanvasIcon, label: () => t('Canvas app') },
  open_reader: { app: 'reader', Icon: ReaderIcon, label: () => t('Reader app') },
  open_live_preview: { app: 'live-preview', Icon: LivePreviewIcon, label: () => t('Live Preview') },
}
export const isOpenTool = tool => Object.hasOwn(APPS, tool)

function cardTitle(meta, descriptor, path, arg) {
  if (meta.app === 'live-preview') {
    const custom = descriptor?.title ?? arg('title')
    if (custom) return custom
    try {
      const parsed = new URL(path)
      if (parsed.host) return parsed.host
    } catch { /* fall through */ }
    return meta.label()
  }
  return path.split('/').pop() || meta.label()
}

export function SideAppCard({ tool, done, isError, content, arg, sessionId, actions }) {
  const meta = APPS[tool]
  if (!meta) return null
  const descriptor = done && !isError ? descriptorFromResult(contentText(content)) : undefined
  const path = descriptor?.displayPath ?? (meta.app === 'live-preview' ? arg('url') : arg('path')) ?? ''
  const failed = done && (isError === true || descriptor === undefined)
  const reopen = () => {
    if (!descriptor) return
    void Promise.resolve(actions.openSideApp(sessionId, descriptor, { reopen: true })).catch(error => actions.reportError?.(error, 'side-app-open'))
  }
  return h(DeepViewRow, {
    className: 'bt-sapp-card',
    icon: meta.Icon,
    label: cardTitle(meta, descriptor, path, arg),
    summary: failed ? t("Couldn't open {path}", { path }) : done ? path : t('Opening {path}…', { path }),
    phase: done ? 'end' : 'start',
    isError: failed,
    headerAction: descriptor
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: reopen }, t('Open'))
      : null,
    dataAttrs: { 'data-failed': failed || undefined, 'data-app': meta.app },
  })
}
