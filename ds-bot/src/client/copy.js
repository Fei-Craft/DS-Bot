// Shared plain-language copy glossary for core chat commands and queue actions.
// Keeps user-facing copy free of internal jargon ("part", "steer") while leaving
// slash command identifiers (`/new-part`) and RPC payloads (`{ kind: 'steer' }`) intact.
import { t } from './i18n.js'

// -------------------------------------------------------------------------
// Clean section (`/new-part`) copy — preserves the single continuous
// conversation model in docs/vision.md while avoiding raw "part" jargon.

export const freshConversationLabel = () => t('Start a clean section')

export const freshConversationDescription = (isGroup = false) => (
  isGroup
    ? t('Start a clean section for idle Bots here, or add @Bot')
    : t('Begin with a clean context; earlier messages stay searchable')
)

// Refusal and group-outcome strings for `/new-part` live in `./new-part-copy.js`,
// and lazy queue-dock strings live in `./queue-copy.js`, so eager importers of
// `copy.js` do not hoist lazy strings into the desktop app's cold-start bundle.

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
