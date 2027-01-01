// Sidebar update indicator and popover card. Extracted from sidebar.js so desktop
// cold-start JS never loads update-action UI while no update is pending.
import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CloudDownloadIcon } from './icons.js'
import { useLinger, useViewport } from './motion.js'
import { hostText, t } from './i18n.js'
import { showsDshRow } from './dsh-offer.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { Dialog } from './ui/dialog.js'

// The update button at the sidebar's top right: a cloud while a newer DS Bot —
// or a newer verified DSH — is available, then the install's progress and
// result. Its card has one row each for the bot and DSH, with their versions,
// the release notes link, and each row's own button.
export function UpdateButton({ useUpdate, actions }) {
  const update = useUpdate(value => value)
  const [open, setOpen] = useState(false)
  const [shown, leaving] = useLinger(open, 120)
  const [box, setBox] = useState(null)
  const [error, setError] = useState('')
  const [dshError, setDshError] = useState('')
  const button = useRef(null)
  useEscape(() => { setOpen(false); button.current?.focus() }, open, { priority: ESCAPE_PRIORITY.MENU })
  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => {
      if (event.target instanceof Element && (event.target.closest('.bt-update-pop') || button.current?.contains(event.target))) return
      setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => { window.removeEventListener('mousedown', onDown) }
  }, [open])
  const phase = update?.phase ?? 'idle'
  const dsh = update?.dsh
  const dshPhase = dsh?.phase ?? 'idle'
  const dshRow = showsDshRow(dsh, update?.app)
  // Hooks first: an update that turns visible after the sidebar mounted would
  // otherwise add hooks on a later render and crash the slot.
  const tick = useViewport(open)
  useLayoutEffect(() => {
    if (!open) return
    const rect = button.current?.getBoundingClientRect()
    if (rect) setBox({ left: Math.max(8, Math.min(rect.left, window.innerWidth - 288)), top: rect.bottom + 6 })
  }, [open, tick])
  if (!update?.available && !dshRow && phase === 'idle' && dshPhase === 'idle') return null
  const cloudPhase = phase === 'installing' || dshPhase === 'installing' ? 'installing' : phase !== 'idle' ? phase : dshPhase
  const toggle = () => setOpen(value => !value)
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
  const isRollback = phase !== 'idle' && update?.action === 'rollback'
  const botTargetVersion = phase === 'idle' ? update?.latest : (update?.installed ?? update?.targetVersion ?? update?.latest)
  const message = error || (phase === 'failed' ? update.error : '')
  const dshMessage = dshError || (dshPhase === 'failed' ? dsh?.error : '')
  const label = phase === 'installing' ? (isRollback ? t('Rolling back DS Bot…') : t('Updating DS Bot…'))
    : dshPhase === 'installing' ? t('Updating DSH…')
      : phase === 'installed' ? t('DS Bot {version} is installed. Restart DSH to use it.', { version: botTargetVersion })
        : phase === 'updated' ? t('DS Bot {version} is installed.', { version: botTargetVersion })
          : dshPhase === 'installed' ? t('Restart DSH to start using DSH {version}.', { version: dsh.installed ?? dsh.verified })
            : phase === 'failed' ? (isRollback
                ? (botTargetVersion ? t('Could not roll back to {version}.', { version: botTargetVersion }) : t('Could not roll back.'))
                : (message ? t('The update did not finish: {reason}', { reason: hostText(message) }) : t('DS Bot update')))
              : dshPhase === 'failed' ? (dshMessage ? t('The update did not finish: {reason}', { reason: hostText(dshMessage) }) : t('DSH update'))
                : update?.available ? t('DS Bot {version} is available', { version: update.latest })
                  : dsh?.verified ? t('DSH {version} is available', { version: dsh.verified }) : t('DS Bot update')
  const dshText = dshPhase === 'installed'
    ? t('Restart DSH to start using DSH {version}.', { version: dsh.installed ?? dsh.verified })
    : dsh?.available === false && dsh?.blockedBy
      ? t('Update DS Bot {version} first.', { version: dsh.blockedBy })
      : t('You have {version}.', { version: dsh?.current })
  return h(Fragment, null,
    h('button', {
      ref: button, type: 'button', className: 'bt-round bt-update', 'data-phase': cloudPhase, 'aria-label': label, title: label,
      'aria-haspopup': 'dialog', 'aria-expanded': open, onClick: toggle,
    }, h(CloudDownloadIcon, { done: phase === 'installed' || phase === 'updated' }), phase === 'failed' || dshPhase === 'failed' ? h('span', { className: 'bt-update-dot', 'aria-hidden': true }) : null),
    shown && box ? h(Dialog, { variant: 'anchored', dismiss: 'none', portal: true, leaving, label: update?.available || phase !== 'idle' ? t('DS Bot update') : t('DSH update'), style: box, className: 'bt-update-pop' },
      update?.available || phase !== 'idle' ? h(Fragment, null,
        h('div', { className: 'bt-update-title' }, (phase === 'installed' || phase === 'updated') && !isRollback ? t('Update installed') : t('DS Bot {version}', { version: botTargetVersion })),
        h('div', { className: 'bt-update-text' }, phase === 'installed'
          ? t('Restart DSH to start using DS Bot {version}.', { version: botTargetVersion })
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
        h('div', { className: 'bt-update-title' }, t('DSH {version}', { version: dsh.verified })),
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
                }, dshPhase === 'installing' ? t('Updating…') : dshPhase === 'failed' ? t('Try again') : t('Update')))) : null) : null)
}
