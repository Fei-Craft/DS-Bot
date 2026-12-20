// Plain-language refusal and group outcome copy for `/new-part`.
// Kept separate from `copy.js` so the desktop app's cold-start eager chunk does not
// hoist lazy `/new-part` execution strings into `index.js`.
import { t } from './i18n.js'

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
