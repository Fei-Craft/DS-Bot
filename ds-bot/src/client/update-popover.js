import { createElement as h, Fragment, useEffect, useLayoutEffect, useState } from 'react'
import { hostText, t } from './i18n.js'
import {
  botUpdateRestartText,
  engineInstalledRestartText,
  engineUpdateDialogLabel,
  engineVersionHeading,
} from './brand-update-copy.js'
import { useLinger, useViewport } from './motion.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { Dialog } from './ui/dialog.js'

// Click-to-open popover for the sidebar UpdateButton, split out so the dialog markup,
// update/rollback actions, and restart copy stay off the desktop cold-start path.
export function UpdatePopover({
  open,
  setOpen,
  button,
  update,
  actions,
  phase,
  dsh,
  dshPhase,
  dshRow,
  isRollback,
  botTargetVersion,
  message,
  dshMessage,
  setError,
  setDshError,
}) {
  const [shown, leaving] = useLinger(open, 120)
  const [box, setBox] = useState(null)
  useEscape(() => { setOpen(false); button.current?.focus() }, open, { priority: ESCAPE_PRIORITY.MENU })
  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => {
      if (event.target instanceof Element && (event.target.closest('.bt-update-pop') || button.current?.contains(event.target))) return
      setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => { window.removeEventListener('mousedown', onDown) }
  }, [open, setOpen, button])
  const tick = useViewport(open)
  useLayoutEffect(() => {
    if (!open) return
    const rect = button.current?.getBoundingClientRect()
    if (rect) setBox({ left: Math.max(8, Math.min(rect.left, window.innerWidth - 288)), top: rect.bottom + 6 })
  }, [open, tick, button])

  if (!shown || !box) return null

  const start = () => {
    setError('')
    void actions.installUpdate().catch(failure => setError(hostText(failure?.message ?? String(failure))))
  }
  const startRollback = () => {
    if (!update?.targetVersion || typeof actions.rollbackUpdate !== 'function') return
    setError('')
    void actions.rollbackUpdate(update.targetVersion).catch(failure => setError(hostText(failure?.message ?? String(failure))))
  }
  const startDsh = () => {
    setDshError('')
    void actions.installDshUpdate().catch(failure => setDshError(hostText(failure?.message ?? String(failure))))
  }
  const dshText = dshPhase === 'installed'
    ? engineInstalledRestartText(dsh.installed ?? dsh.verified)
    : dsh?.available === false && dsh?.blockedBy
      ? t('Update DS Bot {version} first.', { version: dsh.blockedBy })
      : t('You have {version}.', { version: dsh?.current })

  return h(Dialog, {
    variant: 'anchored',
    dismiss: 'none',
    portal: true,
    leaving,
    label: update?.available || phase !== 'idle' ? t('DS Bot update') : engineUpdateDialogLabel(),
    style: box,
    className: 'bt-update-pop',
  },
    update?.available || phase !== 'idle' ? h(Fragment, null,
      h('div', { className: 'bt-update-title' }, (phase === 'installed' || phase === 'updated') && !isRollback ? t('Update installed') : t('DS Bot {version}', { version: botTargetVersion })),
      h('div', { className: 'bt-update-text' }, phase === 'installed'
        ? botUpdateRestartText(botTargetVersion)
        : phase === 'updated' ? t('DS Bot {version} is installed.', { version: botTargetVersion })
          : t('You have {version}.', { version: update.current })),
      message ? h('div', { className: 'bt-update-error', role: 'alert' }, isRollback ? t('The rollback did not finish: {reason}', { reason: hostText(message) }) : t('The update did not finish: {reason}', { reason: hostText(message) })) : null,
      h('div', { className: 'bt-update-actions' },
        update.notesUrl ? h('a', { className: 'bt-update-notes', href: update.notesUrl, target: '_blank', rel: 'noopener noreferrer' }, t("What's new")) : null,
        phase === 'installed' || phase === 'updated'
          ? null
          : isRollback && phase === 'failed'
            ? (update.targetVersion && typeof actions.rollbackUpdate === 'function'
                ? h('button', { type: 'button', className: 'bt-update-go', onClick: startRollback }, t('Try again'))
                : null)
            : h('button', {
                type: 'button', className: 'bt-update-go', disabled: phase === 'installing', onClick: start,
              }, phase === 'installing' ? (isRollback ? t('Rolling back…') : t('Updating…')) : phase === 'failed' ? t('Try again') : t('Update')))) : null,
    isRollback && phase === 'failed' && update?.available && update?.latest ? h('div', { className: 'bt-update-dsh' },
      h('div', { className: 'bt-update-title' }, t('DS Bot {version}', { version: update.latest })),
      h('div', { className: 'bt-update-text' }, t('You have {version}.', { version: update.current })),
      h('div', { className: 'bt-update-actions' },
        h('button', { type: 'button', className: 'bt-update-go', onClick: start }, t('Update')))) : null,
    dshRow ? h('div', { className: 'bt-update-dsh' },
      h('div', { className: 'bt-update-title' }, engineVersionHeading(dsh.verified)),
      h('div', { className: 'bt-update-text' }, dshText),
      dshMessage ? h('div', { className: 'bt-update-error', role: 'alert' }, t('The update did not finish: {reason}', { reason: hostText(dshMessage) })) : null,
      h('div', { className: 'bt-update-actions' },
        dsh.kind === 'app' ? (dsh.available
          ? h('button', { type: 'button', className: 'bt-update-go', onClick: () => void actions.openAppUpdates(dsh.verified).catch(() => {}) }, t('Open updates'))
          : null)
          : !dsh.available && dshPhase === 'idle' ? null
            : dshPhase === 'installed' ? null
              : h('button', {
                type: 'button', className: 'bt-update-go', disabled: dshPhase === 'installing', onClick: startDsh,
              }, dshPhase === 'installing' ? t('Updating…') : dshPhase === 'failed' ? t('Try again') : t('Update')))) : null)
}
