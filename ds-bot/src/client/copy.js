// Shared plain-language copy glossary for core chat commands and queue actions.
// Keeps user-facing copy free of internal jargon ("part", "steer") while leaving
// slash command identifiers (`/new-part`) and RPC payloads (`{ kind: 'steer' }`) intact.
import { t } from './i18n.js'

// -------------------------------------------------------------------------
// Fresh conversation (`/new-part`) copy

export const freshConversationLabel = () => t('Start fresh conversation')

export const freshConversationDescription = (isGroup = false) => (
  isGroup
    ? t('Start a fresh conversation for idle Bots here, or add @Bot')
    : t('Begin with a clean context; earlier messages stay searchable')
)

// Refusal and group-outcome strings for `/new-part` live in `./new-part-copy.js` so
// eager importers of `copy.js` do not pull lazy `/new-part` execution strings into
// the desktop app's cold-start bundle.

// -------------------------------------------------------------------------
// Queue dock & composer "Send now" copy (replaces internal "steer" verb)

export const queueSendNowLabel = (running, canSendIdle) => (
  running || !canSendIdle ? t('Send now') : t('Send queued message')
)

export const queueSendNowTitle = (running, canSendIdle) => (
  running
    ? t('Send now (interrupts the current turn)')
    : canSendIdle
      ? undefined
      : t('Only while a turn is running')
)

export const queueSendNowError = running => (
  running
    ? t('Couldn’t send the queued message right now. Try again.')
    : t('Couldn’t send the queued message. Try again.')
)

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
