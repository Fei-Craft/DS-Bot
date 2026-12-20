// Plain-language label, description, refusal, and group outcome copy for `/new-part`.
// Kept separate from `copy.js` so the desktop app's cold-start eager chunk does not
// hoist lazy `/new-part` strings into `index.js`.
import { t } from './i18n.js'

export const freshConversationLabel = () => t('Start a clean section')

export const freshConversationDescription = (isGroup = false) => (
  isGroup
    ? t('Start a clean section for idle Bots here, or add @Bot')
    : t('Begin with a clean context; earlier messages stay searchable')
)

export const freshConversationRefusals = {
  loading: () => t('DS Bot is still loading this chat.'),
  attachments: () => t('Starting a clean section does not take attachments.'),
  olderConversation: () => t('Open the latest section to start a clean one.'),
  dmArgs: () => t('Use /new-part with no arguments in a direct chat.'),
  groupArgs: () => t('Use /new-part for all idle Bots, or /new-part @Bot to pick specific members.'),
  chatGone: () => t('This chat is no longer available.'),
  unavailable: () => t('Could not start a clean section right now'),
}

export const freshConversationOutcomes = {
  started: names => t('Started a clean section for {names}', { names }),
  startedSkippedBusyAndFailed: (switched, busy, failed) => t(
    'Started a clean section for {switched}; skipped busy: {busy}; could not switch: {failed}',
    { switched, busy, failed },
  ),
  startedFailed: (switched, failed) => t(
    'Started a clean section for {switched}; could not switch: {failed}',
    { switched, failed },
  ),
  startedSkippedBusy: (switched, busy) => t(
    'Started a clean section for {switched}; skipped busy: {busy}',
    { switched, busy },
  ),
  alreadyFreshSkippedBusyAndFailed: (clean, busy, failed) => t(
    '{clean} already have a clean context; skipped busy: {busy}; could not switch: {failed}',
    { clean, busy, failed },
  ),
  alreadyFreshFailed: (clean, failed) => t(
    '{clean} already have a clean context; could not switch: {failed}',
    { clean, failed },
  ),
  alreadyFreshSkippedBusy: (clean, busy) => t(
    '{clean} already have a clean context; skipped busy: {busy}',
    { clean, busy },
  ),
  alreadyFreshSingle: name => t('{name} already has a clean context', { name }),
  alreadyFreshMany: names => t('{names} already have a clean context', { names }),
  waitBusyAndFailed: (busy, failed) => t(
    'Wait for busy Bots: {busy}; could not switch: {failed}',
    { busy, failed },
  ),
  failed: names => t('Could not start a clean section for {names}', { names }),
  waitBusySingle: name => t('Wait for {name} to finish before starting a clean section', { name }),
  waitBusyMany: names => t('Wait for busy Bots to finish before starting a clean section: {names}', { names }),
}
