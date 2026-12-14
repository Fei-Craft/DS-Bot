export const IMAGE_INPUT_EVENT = 'plugin:ds-bot/image-input'

export function imageInputResults(event) {
  if (event?.type !== IMAGE_INPUT_EVENT || event.ignorable !== true || !Array.isArray(event.data?.messages)) return []
  return event.data.messages.filter(entry => Number.isSafeInteger(entry?.seq) && entry.seq >= 0
    && Array.isArray(entry.outcomes) && entry.outcomes.length > 0
    && entry.outcomes.every(outcome => ['native', 'described', 'unavailable', 'failed'].includes(outcome)))
}
