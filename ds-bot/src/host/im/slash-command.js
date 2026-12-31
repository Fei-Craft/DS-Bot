const BARE_COMMANDS = new Set(['start', 'stop', 'help', 'status', 'new', 'new-part', 'background', 'bg'])
const PAYLOAD_COMMANDS = new Set(['queue', 'steer'])

const normalizeSelfHandle = (accountName) => {
  if (typeof accountName !== 'string') return ''
  const trimmed = accountName.trim()
  if (trimmed === '') return ''
  const handle = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed
  // Only treat single-token handles (Telegram/Slack/Discord usernames) as strict
  // @target discriminators; display names with spaces (WeCom/DingTalk/Feishu) are ignored.
  return /^[^\s@]+$/.test(handle) ? handle.toLowerCase() : ''
}

// Matches a built-in IM slash command from the user's trimmed reply text.
// Bare control commands (/help, /status, /new, /stop, /start, /background) require
// no trailing arguments so natural text like "/help me debug" is never intercepted.
// In multi-bot groups, `/cmd@otherbot` is ignored when our own handle is known.
export function matchImSlashCommand(body, { kind, accountName } = {}) {
  if (typeof body !== 'string') return null
  const trimmed = body.trim()
  if (!trimmed.startsWith('/')) return null
  const match = /^\/([a-z][a-z0-9-]*)(?:@(\S+))?(?:\s+([\s\S]*))?$/i.exec(trimmed)
  if (match === null) return null
  const rawName = match[1].toLowerCase()
  const targetHandle = match[2]
  const rest = match[3] ?? ''
  if (!BARE_COMMANDS.has(rawName) && !PAYLOAD_COMMANDS.has(rawName)) return null
  if (targetHandle !== undefined && kind === 'group') {
    const selfHandle = normalizeSelfHandle(accountName)
    if (selfHandle !== '' && targetHandle.toLowerCase() !== selfHandle) return null
  }
  if (BARE_COMMANDS.has(rawName)) {
    if (rest.trim() !== '') return null
    const name = rawName === 'bg' ? 'background' : (rawName === 'new-part' ? 'new' : rawName)
    return { name, arg: '' }
  }
  return { name: rawName, arg: rest.trim() }
}
