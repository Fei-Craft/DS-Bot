// Sidebar account menu popover and sign-out confirmation dialog. Extracted from
// sidebar.js so desktop cold-start JS renders only the footer gear button until clicked.
import { createElement as h, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { ClockIcon, ConnectorIcon, GaugeIcon, GearIcon, SignInIcon, SignOutIcon, SlidersIcon, SwitchIcon } from './icons.js'
import { stepMenuFocus, useViewport, viewBottom } from './motion.js'
import { t } from './i18n.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { Dialog } from './ui/dialog.js'

const NO_SUBSCRIBE = () => () => {}
const NO_SNAPSHOT = () => null

const measureAnchor = (buttonEl) => {
  const rect = buttonEl?.getBoundingClientRect?.()
  return rect ? { left: rect.left, bottom: viewBottom() - rect.top + 5 } : null
}

export function AccountMenuPopover({ buttonRef, onClose, roster: rosterProp, hooks, actions }) {
  const rosterSource = hooks?.roster
  const syncedRoster = useSyncExternalStore(
    rosterSource?.subscribe ?? NO_SUBSCRIBE,
    rosterSource ? () => rosterSource.getSnapshot() : NO_SNAPSHOT,
  )
  const activeRoster = rosterProp ?? syncedRoster
  const [box, setBox] = useState(() => measureAnchor(buttonRef?.current))
  const menuRef = useRef(null)
  useEscape(() => { onClose(); buttonRef?.current?.focus() }, true, { priority: ESCAPE_PRIORITY.MENU })
  useEffect(() => {
    const onDown = (event) => {
      if (event.target instanceof Element && (event.target.closest('.bt-account-menu') || buttonRef?.current?.contains(event.target))) return
      onClose()
    }
    const onKey = (event) => {
      stepMenuFocus(menuRef.current, event, buttonRef?.current)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey, true) }
  }, [onClose, buttonRef])
  // The shell's account plugin lends its sign-out operation; the item shows only
  // when the plugin's entry is there and its account snapshot says signed in. The
  // entry can arrive after this mounts, so its operations follow the entry.
  const signIn = actions.signInEntry?.() ?? null
  const ops = useMemo(() => signIn?.inject?.() ?? {}, [signIn])
  const accountSource = ops.hooks?.account
  const account = useSyncExternalStore(accountSource?.subscribe ?? NO_SUBSCRIBE, accountSource ? () => accountSource.getSnapshot() : NO_SNAPSHOT)
  const signedIn = signIn !== null && typeof ops.signOut === 'function' && account?.view?.status === 'credential-stored'
  const signedOut = signIn !== null && typeof actions.signIn === 'function' && account?.view?.status === 'signed-out'
  const accountT = actions.accountT?.() ?? (key => key)
  const hasCloudAuth = typeof actions.cloudAuthStatus === 'function'
  const cloudAuth = activeRoster?.cloudAuth ?? null
  const cloudSignedIn = hasCloudAuth && Boolean(cloudAuth?.signedIn && cloudAuth?.user)
  const cloudLabel = cloudSignedIn ? (cloudAuth.user.displayName || cloudAuth.user.email || '') : ''
  const cloudReadOnly = Boolean(activeRoster?.readOnly)
  const [confirm, setConfirm] = useState(null)
  const [busy, setBusy] = useState(false)
  const [signOutError, setSignOutError] = useState('')
  const askCloudSignOut = () => {
    setSignOutError('')
    setConfirm('cloud')
  }
  const askSignOut = async () => {
    setSignOutError('')
    let state = 'none'
    try {
      if (await ops.hasRunningAccountTasks?.()) state = 'running'
    } catch { state = 'unknown' }
    setConfirm(state)
  }
  const cancelSignOut = () => { setConfirm(null); setSignOutError('') }
  const runSignOut = async () => {
    setBusy(true)
    setSignOutError('')
    try {
      if (confirm === 'cloud') await actions.cloudAuthSignOut?.()
      else await ops.signOut()
      setConfirm(null)
      onClose()
    } catch (error) {
      setSignOutError(String(error?.message ?? error))
    } finally {
      setBusy(false)
    }
  }
  const tick = useViewport(true)
  useLayoutEffect(() => {
    const next = measureAnchor(buttonRef?.current)
    if (next) setBox(next)
  }, [buttonRef, tick])
  if (!box) return null
  const openModels = actions.openModels
  const groups = [
    [
      [t('Usage'), GaugeIcon, () => actions.openSettings('usage')],
      openModels ? [t('Models and API keys'), SlidersIcon, () => openModels()] : null,
      [t('Connectors'), ConnectorIcon, () => actions.openConnectors()],
      [t('Scheduled tasks'), ClockIcon, () => (typeof actions.selectPanel === 'function' ? actions.selectPanel('schedules') : actions.openSettings('schedules'))],
      [t('Settings'), GearIcon, () => actions.openSettings('overview')],
    ].filter(Boolean),
    typeof actions.setSurface === 'function' ? [[t('Classic Agent mode'), SwitchIcon, () => actions.setSurface('agent')]] : null,
  ].filter(Boolean)
  if (hasCloudAuth) {
    if (cloudSignedIn) groups.push([[t('Sign out'), SignOutIcon, askCloudSignOut, cloudLabel || undefined, true]])
    else if (typeof actions.openSettings === 'function') groups.push([[t('Sign in to DS Bot'), SignInIcon, () => actions.openSettings('account')]])
  } else if (signedIn) {
    groups.push([[accountT('signOut'), SignOutIcon, askSignOut, undefined, true]])
  } else if (signedOut) {
    groups.push([[t('Sign in to DeepSeek'), SignInIcon, () => actions.signIn()]])
  }
  const confirmLabel = confirm === 'cloud' ? t('Sign out') : accountT('signOut')
  const confirmText = confirm === 'cloud'
    ? t('Sign out of your DS Bot account?')
    : accountT(confirm === 'running' ? 'signOutRunningDescription' : confirm === 'unknown' ? 'signOutUnknownDescription' : 'signOutDescription')
  return createPortal(h('div', { ref: menuRef, className: 'bt-menu bt-menu-up bt-account-menu', role: 'menu', 'aria-label': t('Account'), style: box },
    confirm !== null ? h(Dialog, { variant: 'inline', role: 'alertdialog', label: confirmLabel, className: 'bt-confirm', dismiss: 'none' },
      h('p', { className: 'bt-confirm-text' }, confirmText),
      signOutError !== '' ? h('p', { className: 'bt-confirm-error', role: 'alert' }, signOutError) : null,
      h('div', { className: 'bt-confirm-row' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: cancelSignOut }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-confirm-go', disabled: busy || (confirm === 'cloud' && cloudReadOnly), onClick: () => { void runSignOut() } }, confirmLabel)))
      : groups.map((group, index) => h(Fragment, { key: index },
        index > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
        group.map(([label, Icon, run, hint, stay]) => h('button', {
          key: label, type: 'button', role: 'menuitem',
          onClick: () => {
            if (stay !== true) onClose()
            try {
              void Promise.resolve(run()).catch(error => actions.reportError?.(error, 'menu'))
            } catch (error) {
              actions.reportError?.(error, 'menu')
            }
          },
        }, h(Icon), h('span', { className: 'bt-menu-label' }, label), hint ? h('span', { className: 'bt-menu-hint' }, hint) : null))))), document.body)
}
