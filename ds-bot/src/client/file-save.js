// Save for the cards DSH delivers in a Bot chat (the files a turn presented). The
// card's action slot hands over the present route it would open; the shared helper
// trades exact file coordinates for a short-lived ticket and starts a real HTTP
// attachment download (or legacy chunks + Blob on hosts/channels without it).
import { createElement as h, useState } from 'react'
import { t } from './i18n.js'
import { presentedFileTarget } from './file-target.js'
import { downloadPresentedFile } from './file-download.js'

// The slot's action area on one delivered-file card. DSH's `available` prop reports
// Host desktop availability for native open/reveal actions, not browser download
// capability, so Save stays enabled on headless hosts and only disables while a
// download (`busy`) or native action (`pending`) is running.
export function SaveFileAction({ actionUrl, pending = false }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const target = presentedFileTarget(actionUrl)
  if (target === null) return null
  const save = () => {
    setBusy(true)
    setError(null)
    void downloadPresentedFile(target)
      .catch(failure => setError(failure?.message ?? t('Could not save this file'))).finally(() => setBusy(false))
  }
  return h('span', { className: 'bt-file-save' },
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || pending, onClick: save },
      busy ? t('Saving…') : t('Save')),
    error === null ? null : h('span', { className: 'bt-set-hint', role: 'alert' }, error))
}
