// Screen-share source picker dialog and live preview panel. This module is loaded only
// when a picker opens or the island panel expands, so it stays out of the cold bundle.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { Segmented } from '../../../ds-bot/src/client/motion.js'
import { IslandPanel } from '../../../ds-bot/src/client/ui/island.js'
import { useScrollFade } from '../../../ds-bot/src/client/ui/popover.js'
import { MonitorIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { installStyles } from '../../../ds-bot/src/client/style-install.js'
export { captureScreenShareFrame, hasScreenShareFile, isScreenShareFile, screenShareFrameBudget } from './screen-share-frame.js'

const kindLabel = (kind, count) => {
  const name = kind === 'window' ? t('Windows') : t('Screens')
  return `${name} (${count})`
}

function pickerLists(sources) {
  const screens = []
  const windows = []
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source || typeof source !== 'object') continue
    if (source.kind === 'window') windows.push(source)
    else screens.push(source)
  }
  return { screens, windows }
}

export function ScreenSharePickerDialog({ controller, snapshot, roster = null, sessionId = null }) {
  const pick = snapshot?.pick ?? null
  const [kind, setKind] = useState('screen')
  const [selectedId, setSelectedId] = useState('')
  const listRef = useRef(null)
  useScrollFade(listRef, { active: Boolean(pick), syncKey: pick?.requestId ?? null })
  const bot = roster?.byId?.[sessionId]
  const isRoom = Boolean(roster?.roomsById?.[sessionId])
  const shareName = bot?.name ?? roster?.roomsById?.[sessionId]?.name ?? ''
  const modelRef = bot?.model ?? bot?.appliedModel
  const modelEntry = (roster?.models ?? []).find(item => item?.ref === modelRef)
  const modelWarning = !isRoom && modelEntry && Array.isArray(modelEntry.input) && !modelEntry.input.includes('image')
    ? t('The current model does not accept images. Choose an image-capable model or pause screen sharing.')
    : ''

  const { screens, windows } = pickerLists(pick?.sources)
  useEffect(() => {
    setSelectedId('')
    if (screens.length === 0 && windows.length > 0) setKind('window')
    else setKind('screen')
  }, [pick?.requestId])

  const list = kind === 'window' ? windows : screens
  const choose = () => {
    if (pick && selectedId !== '') void controller.choose(pick.requestId, selectedId)
  }

  if (pick === null) {
    if (snapshot?.error !== 'permission' && snapshot?.error !== 'failed') return null
    const denied = snapshot.error === 'permission'
    return h(Dialog, {
      open: true,
      label: t('Screen sharing'),
      onClose: () => controller.clearError(),
      className: 'dsb-screen-share-dialog',
    },
    h('div', { className: 'dsb-screen-share-dialog-body' },
      h('h2', { className: 'dsb-screen-share-dialog-title' }, denied ? t('Screen recording permission is blocked') : t('Screen sharing failed. Try again.')),
      denied ? h('p', { className: 'dsb-screen-share-privacy' }, t('Allow screen recording for DS Bot in System Settings → Privacy & Security → Screen & System Audio Recording, then try again.')) : null,
      h('div', { className: 'dsb-screen-share-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => controller.clearError() }, t('Close')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { controller.clearError(); controller.begin() } }, t('Try again')))))
  }

  return h(Dialog, {
    open: true,
    label: t('Choose what to share'),
    title: t('Choose what to share'),
    onClose: () => { controller.cancelPick() },
    className: 'dsb-screen-share-dialog',
    footer: h('div', { className: 'dsb-screen-share-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => controller.cancelPick() }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: selectedId === '', onClick: choose }, t('Share'))),
  },
  h('div', { className: 'dsb-screen-share-dialog-body' },
    h('p', { className: 'dsb-screen-share-privacy' },
      t('This screen is shared with {name}. Each time you send a message, the current frame is attached as an image.', { name: shareName || t('this chat') })),
    isRoom ? h('p', { className: 'dsb-screen-share-note' }, t('In group chats, the screenshot is attached as a group message image.')) : null,
    modelWarning ? h('p', { className: 'dsb-screen-share-warning', role: 'status' }, modelWarning) : null,
    snapshot?.permission === 'denied' || snapshot?.permission === 'restricted'
      ? h('p', { className: 'dsb-screen-share-warning', role: 'alert' }, t('Screen recording permission is blocked'))
      : null,
    h(Segmented, { label: t('Source type'), value: kind, className: 'dsb-screen-share-seg' },
      h('button', { type: 'button', 'aria-pressed': kind === 'screen', onClick: () => setKind('screen') }, kindLabel('screen', screens.length)),
      h('button', { type: 'button', 'aria-pressed': kind === 'window', onClick: () => setKind('window') }, kindLabel('window', windows.length))),
    h('div', { className: 'dsb-screen-share-sources', ref: listRef, role: 'list' },
      list.length === 0
        ? h('p', { className: 'dsb-screen-share-empty' }, t('No sources found'))
        : list.map(source => h('button', {
          key: source.id,
          type: 'button',
          className: 'dsb-screen-share-source',
          'data-selected': source.id === selectedId ? '' : undefined,
          role: 'listitem',
          onClick: () => setSelectedId(source.id),
          onDoubleClick: () => { setSelectedId(source.id); controller.choose(pick.requestId, source.id) },
        },
        source.thumbnail
          ? h('img', { className: 'dsb-screen-share-thumb', src: source.thumbnail, alt: '' })
          : h('span', { className: 'dsb-screen-share-thumb dsb-screen-share-thumb-blank', 'aria-hidden': true }, h(MonitorIcon)),
        h('span', { className: 'dsb-screen-share-source-name' }, source.name || t('Untitled')))))))
}

export function ScreenSharePanel({ controller, snapshot }) {
  const videoRef = useRef(null)
  useEffect(() => {
    const node = videoRef.current
    if (!node) return undefined
    node.srcObject = controller.getStream?.() ?? null
    try { void Promise.resolve(node.play?.()).catch(() => {}) } catch { /* the element is gone */ }
    return () => { try { node.srcObject = null } catch { /* the element is gone */ } }
  }, [controller, snapshot?.generation, snapshot?.phase])
  const paused = snapshot?.phase === 'paused'
  return h(IslandPanel, { label: t('Screen sharing'), className: 'dsb-screen-share-panel' },
    h('div', { className: 'dsb-screen-share-panel-body' },
      h('div', { className: 'dsb-screen-share-preview-wrap' },
        h('video', {
          ref: videoRef,
          className: 'dsb-screen-share-preview',
          muted: true,
          playsInline: true,
          autoPlay: true,
          'aria-label': t('Screen share preview'),
        }),
        paused ? h('span', { className: 'dsb-screen-share-paused-tag' }, t('Paused')) : null),
      h('div', { className: 'dsb-screen-share-panel-meta' },
        h('span', { className: 'dsb-screen-share-panel-name' }, snapshot?.sourceName || t('Shared screen')),
        h('span', { className: 'dsb-screen-share-panel-state' }, paused ? t('Screen sharing paused') : t('Screen sharing'))),
      h('div', { className: 'dsb-screen-share-panel-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { if (paused) controller.resume(); else controller.pause() } },
          paused ? t('Resume screen sharing') : t('Pause screen sharing')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { controller.begin() } }, t('Switch source')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => controller.stop() }, t('Stop screen sharing')))))
}

export const SCREEN_SHARE_CSS = ".dsb-screen-share-dialog-body{display:flex;flex-direction:column;gap:12px;padding:12px 16px 16px;min-height:0}\n.dsb-screen-share-dialog-title{margin:0;font-size:15px;line-height:20px;font-weight:600;color:var(--bt-ink)}\n.dsb-screen-share-privacy{margin:0;font-size:13px;line-height:19px;color:var(--bt-ink-2)}\n.dsb-screen-share-note{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-3)}\n.dsb-screen-share-warning{margin:0;padding:8px 10px;border-radius:8px;background:var(--bt-warn-soft,var(--bt-hover));color:var(--bt-warn);font-size:12px;line-height:17px}\n.dsb-screen-share-seg{max-width:100%}\n.dsb-screen-share-sources{display:flex;flex-direction:column;gap:8px;max-height:340px;overflow:auto;overscroll-behavior:contain;padding:2px}\n.dsb-screen-share-source{display:flex;align-items:center;gap:12px;width:100%;padding:6px;border:.5px solid transparent;border-radius:10px;background:none;color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer}\n.dsb-screen-share-source:hover{background:var(--bt-hover)}\n.dsb-screen-share-source[data-selected]{border-color:var(--bt-accent);background:color-mix(in srgb,var(--bt-accent) 10%,transparent)}\n.dsb-screen-share-source:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}\n.dsb-screen-share-thumb{flex:none;width:160px;height:90px;object-fit:cover;border-radius:8px;background:var(--bt-hover)}\n.dsb-screen-share-thumb-blank{display:grid;place-items:center;color:var(--bt-ink-3)}\n.dsb-screen-share-source-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:18px}\n.dsb-screen-share-empty{margin:0;padding:16px;text-align:center;color:var(--bt-ink-3);font-size:13px}\n.dsb-screen-share-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:0 16px 16px}\n.dsb-screen-share-panel-body{display:flex;flex-direction:column;gap:8px}\n.dsb-screen-share-preview-wrap{position:relative;border-radius:10px;overflow:hidden;background:var(--bt-main)}\n.dsb-screen-share-preview{display:block;width:100%;max-height:220px;object-fit:contain;background:var(--bt-main)}\n.dsb-screen-share-paused-tag{position:absolute;inset:auto auto 8px 8px;padding:2px 8px;border-radius:999px;background:var(--bt-warn-soft,var(--bt-hover));color:var(--bt-warn);font-size:11px;line-height:16px}\n.dsb-screen-share-panel-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;line-height:17px;color:var(--bt-ink-2)}\n.dsb-screen-share-panel-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.dsb-screen-share-panel-state{flex:none;color:var(--bt-ink-3)}\n.dsb-screen-share-panel-actions{display:flex;flex-wrap:wrap;gap:6px}\n.dsb-screen-share-btn{color:var(--bt-ink-2)}\n.dsb-screen-share-btn[data-active]{color:var(--bt-accent)}\n"
installStyles(SCREEN_SHARE_CSS, 'screen-share')
