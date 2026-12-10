// Thin entry barrel preserving the lazy-loaded `./engine-settings.js` chunk entry
// and keeping the legacy inline sign-out `role: 'alertdialog'` confirmation intact
// until the dedicated Dialog carrier migration PR moves it to `ui/dialog.js`.
import { createElement as h } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { AccountSettingsPage as BaseAccountSettingsPage } from './engine-settings/account.js'

export * from './engine-settings/index.js'

function renderSignOutConfirm({ warning, busy, readOnly, onCancel, onConfirm }) {
  return h('div', { className: 'dsb-acct-confirm', role: 'alertdialog', 'aria-label': t('Sign out') },
    h('span', { className: 'dsb-acct-confirm-msg' }, warning),
    h('div', { className: 'dsb-engine-inline' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onCancel }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-danger', 'data-confirm-signout': '', disabled: busy || readOnly, onClick: onConfirm }, t('Confirm sign out'))))
}

export function AccountSettingsPage(props) {
  return h(BaseAccountSettingsPage, { ...props, renderSignOutConfirm })
}
