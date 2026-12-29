// Plain-language copy for the lazy-loaded queue dock ("Send now" instead of "steer").
import { t } from './i18n.js'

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

export const queueSendNowBatchError = () => t('Couldn’t send the queued messages right now. Try again.')
