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

export const freshConversationRefusals = {
  loading: () => t('DS Bot is still loading this chat.'),
  attachments: () => t('Starting a fresh conversation does not take attachments.'),
  olderConversation: () => t('Open the latest conversation to start a fresh one.'),
  dmArgs: () => t('Use /new-part with no arguments in a direct chat.'),
  groupArgs: () => t('Use /new-part for all idle Bots, or /new-part @Bot to pick specific members.'),
  chatGone: () => t('This chat is no longer available.'),
  unavailable: () => t('Could not start a fresh conversation right now'),
}

export const freshConversationOutcomes = {
  started: names => t('Started a fresh conversation for {names}', { names }),
  startedSkippedBusyAndFailed: (switched, busy, failed) => t(
    'Started a fresh conversation for {switched}; skipped busy: {busy}; could not switch: {failed}',
    { switched, busy, failed },
  ),
  startedFailed: (switched, failed) => t(
    'Started a fresh conversation for {switched}; could not switch: {failed}',
    { switched, failed },
  ),
  startedSkippedBusy: (switched, busy) => t(
    'Started a fresh conversation for {switched}; skipped busy: {busy}',
    { switched, busy },
  ),
  alreadyFreshSkippedBusyAndFailed: (clean, busy, failed) => t(
    '{clean} already in a fresh conversation; skipped busy: {busy}; could not switch: {failed}',
    { clean, busy, failed },
  ),
  alreadyFreshFailed: (clean, failed) => t(
    '{clean} already in a fresh conversation; could not switch: {failed}',
    { clean, failed },
  ),
  alreadyFreshSkippedBusy: (clean, busy) => t(
    '{clean} already in a fresh conversation; skipped busy: {busy}',
    { clean, busy },
  ),
  alreadyFreshSingle: name => t('{name} is already in a fresh conversation', { name }),
  alreadyFreshMany: names => t('{names} are already in a fresh conversation', { names }),
  waitBusyAndFailed: (busy, failed) => t(
    'Wait for busy Bots: {busy}; could not switch: {failed}',
    { busy, failed },
  ),
  failed: names => t('Could not start a fresh conversation for {names}', { names }),
  waitBusySingle: name => t('Wait for {name} to finish before starting a fresh conversation', { name }),
  waitBusyMany: names => t('Wait for busy Bots to finish before starting a fresh conversation: {names}', { names }),
}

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
