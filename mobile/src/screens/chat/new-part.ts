import { parseNewPartLine } from '../../../../ds-bot/src/shared/new-part-syntax.js'

// `/new-part` typed in a Bot's own chat starts a fresh part on the host instead of
// going to the Bot as a message, as on the desktop. Group and DSH Agent chats keep
// sending the text unchanged.
export type NewPartCommand =
  | { kind: 'none' }
  | { kind: 'refuse'; message: string }
  | { kind: 'run' }

export const NEW_PART_ATTACHMENT_REFUSAL = '/new-part does not take attachments.'
export const NEW_PART_ARGS_REFUSAL = 'Use /new-part with no arguments in a direct chat.'
export const NEW_PART_BROWSER_REFUSAL = 'Not available from a browser. Use the phone app or the computer.'

export function newPartCommand(text: string, { direct, attachments, allowed }: { direct: boolean; attachments: number; allowed: boolean }): NewPartCommand {
  if (!direct) return { kind: 'none' }
  const parsed = parseNewPartLine(text)
  if (parsed === null) return { kind: 'none' }
  if (attachments > 0) return { kind: 'refuse', message: NEW_PART_ATTACHMENT_REFUSAL }
  if (!parsed.bare) return { kind: 'refuse', message: NEW_PART_ARGS_REFUSAL }
  if (!allowed) return { kind: 'refuse', message: NEW_PART_BROWSER_REFUSAL }
  return { kind: 'run' }
}
