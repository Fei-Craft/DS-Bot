// Shared plain-language copy for eager composer queue placeholder ("Send now" instead of "steer").
// `/new-part` strings live in `./new-part-copy.js` and lazy queue-dock strings live in
// `./queue-copy.js`, so eager importers of `copy.js` do not hoist lazy strings into the
// desktop app's cold-start bundle.
import { t } from './i18n.js'

// -------------------------------------------------------------------------
// Composer "Send now" placeholder copy (replaces internal "steer" verb)

export const composerSendQueuedPlaceholder = ({ running, enterToSend = true, shortcut = 'Ctrl+Enter' }) => {
  if (running) {
    return enterToSend
      ? t('Press Enter to send queued messages now')
      : t('Press {shortcut} to send queued messages now', { shortcut })
  }
  return enterToSend
    ? t('Press Enter to send queued messages')
    : t('Press {shortcut} to send queued messages', { shortcut })
}

export const queueSendNowBatchError = () => t('Couldn’t send the queued messages right now. Try again.')
