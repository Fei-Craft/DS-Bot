// Shared human-readable tool label registry for approval cards and tool surfaces.
// Maps built-in and MCP tool IDs to plain action phrases, formats unknown snake_case
// or namespaced IDs into readable words, and exposes the raw tool ID separately for
// collapsible technical details.
import { t } from './i18n.js'

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'vault_shell', 'shell', 'run_command', 'execute_command', 'terminal'])
const FILE_EDIT_TOOLS = new Set(['write', 'edit', 'apply_patch', 'write_file', 'edit_file', 'create_file', 'str_replace', 'str_replace_editor', 'notebook_edit'])
const FILE_READ_TOOLS = new Set(['read', 'read_file', 'view_file', 'cat', 'open_file'])
const FILE_SEARCH_TOOLS = new Set(['glob', 'grep', 'find_files', 'search_files', 'list_dir', 'ls', 'ripgrep'])
const WEB_SEARCH_TOOLS = new Set(['web_search', 'web_search_v2', 'search_web', 'google_search', 'bing_search', 'tavily_search'])
const WEB_FETCH_TOOLS = new Set(['fetch', 'web_fetch', 'fetch_url', 'http_fetch', 'http_request', 'download_url'])
const BROWSER_TOOLS = new Set(['browser', 'open_url', 'navigate', 'browser_navigate', 'browser_click', 'browser_type', 'browser_screenshot', 'browser_eval', 'browser_open'])
const COMPUTER_TOOLS = new Set(['computer', 'computer_use', 'screenshot', 'mouse_click', 'keyboard_type'])
const CODE_RUN_TOOLS = new Set(['code_mode', 'run_code', 'eval_js', 'execute_code', 'python'])
const MAIL_READ_TOOLS = new Set(['read_email', 'list_emails', 'search_emails', 'get_email', 'mail_read', 'mail_search', 'mail_list'])
const MAIL_DRAFT_TOOLS = new Set(['draft_email', 'mail_draft'])
const MAIL_SEND_TOOLS = new Set(['send_email', 'reply_email', 'mail_send'])
const MEMORY_READ_TOOLS = new Set(['read_memory', 'search_memory'])
const MEMORY_WRITE_TOOLS = new Set(['memory', 'save_memory', 'update_memory'])
const SCHEDULE_TOOLS = new Set(['schedule', 'schedule_task', 'create_schedule', 'delete_schedule'])

const ACRONYMS = new Map([
  ['api', 'API'],
  ['cli', 'CLI'],
  ['cpu', 'CPU'],
  ['csv', 'CSV'],
  ['db', 'DB'],
  ['dns', 'DNS'],
  ['dom', 'DOM'],
  ['fs', 'FS'],
  ['git', 'Git'],
  ['github', 'GitHub'],
  ['gitlab', 'GitLab'],
  ['html', 'HTML'],
  ['http', 'HTTP'],
  ['https', 'HTTPS'],
  ['id', 'ID'],
  ['imap', 'IMAP'],
  ['ip', 'IP'],
  ['js', 'JS'],
  ['json', 'JSON'],
  ['llm', 'LLM'],
  ['mcp', 'MCP'],
  ['ocr', 'OCR'],
  ['os', 'OS'],
  ['pdf', 'PDF'],
  ['pr', 'PR'],
  ['rpc', 'RPC'],
  ['smtp', 'SMTP'],
  ['sql', 'SQL'],
  ['ssh', 'SSH'],
  ['ts', 'TS'],
  ['ui', 'UI'],
  ['uri', 'URI'],
  ['url', 'URL'],
  ['xml', 'XML'],
  ['yaml', 'YAML'],
])

function cleanText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

/**
 * Extracts the raw tool identifier from an approval object or string.
 */
export function rawToolId(approvalOrTool) {
  if (typeof approvalOrTool === 'string') return cleanText(approvalOrTool)
  return cleanText(approvalOrTool?.tool) || cleanText(approvalOrTool?.toolName)
}

/**
 * Strips MCP / namespace prefixes to separate server/namespace from the local tool key.
 *
 * For `mcp__<server>__<tool>` identifiers, both server names and tool names may contain
 * `__` without an unambiguous delimiter; `lastIndexOf('__')` intentionally prioritizes
 * preserving multi-segment MCP server names (e.g. `mcp__my__server__tool`), while the
 * unmodified raw tool ID remains visible in `TechnicalDetails`.
 */
function stripNamespace(toolId) {
  const raw = cleanText(toolId)
  if (!raw) return { namespace: '', local: '', isMcp: false }
  // `mcp__server__tool_name` (including server names containing `__`)
  if (raw.length > 5 && raw.slice(0, 5).toLowerCase() === 'mcp__') {
    const rest = raw.slice(5)
    const sepIdx = rest.lastIndexOf('__')
    if (sepIdx > 0 && sepIdx < rest.length - 2) {
      return { namespace: rest.slice(0, sepIdx), local: rest.slice(sepIdx + 2), isMcp: true }
    }
    return { namespace: 'mcp', local: rest, isMcp: true }
  }
  // `server__tool_name`
  const doubleIdx = raw.indexOf('__')
  if (doubleIdx > 0 && doubleIdx < raw.length - 2) {
    return { namespace: raw.slice(0, doubleIdx), local: raw.slice(doubleIdx + 2), isMcp: false }
  }
  // `server:tool`, `server/tool`, `server.tool`
  const sepMatch = raw.match(/^([^:/.]+)[:/.](.+)$/)
  if (sepMatch) return { namespace: sepMatch[1], local: sepMatch[2], isMcp: false }
  return { namespace: '', local: raw, isMcp: false }
}

function splitWords(segment) {
  const normalized = String(segment ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
  const withoutVersion = normalized.replace(/\bv\d+\b$/i, '').trim()
  return (withoutVersion || normalized).split(/\s+/).filter(Boolean)
}

function formatWord(word, capitalizeFirst) {
  const lower = word.toLowerCase()
  if (ACRONYMS.has(lower)) return ACRONYMS.get(lower)
  if (capitalizeFirst) return lower.charAt(0).toUpperCase() + lower.slice(1)
  return lower
}

/**
 * Formats an unknown or namespaced tool identifier into plain readable words.
 * Examples:
 *   `web_search_v2` -> `web search`
 *   `mcp__github__create_issue` -> `GitHub: create issue`
 *   `slack:postMessage` -> `Slack: post message`
 */
export function humanizeToolId(toolId) {
  const raw = cleanText(toolId)
  if (!raw) return ''
  const { namespace, local, isMcp } = stripNamespace(raw)
  const localWords = splitWords(local)
  const localText = localWords.map(w => formatWord(w, false)).join(' ')
  const nsLower = namespace.toLowerCase()
  if (!namespace || (!isMcp && (nsLower === 'builtin' || nsLower === 'default'))) {
    return localText || raw
  }
  const nsWords = splitWords(namespace)
  const nsText = nsWords.map((w, i) => formatWord(w, i === 0)).join(' ')
  if (!nsText) return localText || raw
  if (!localText) return nsText
  return `${nsText}: ${localText}`
}

function classifyTool(toolId) {
  const raw = cleanText(toolId)
  if (!raw) return null
  const { namespace, local, isMcp } = stripNamespace(raw)
  if (isMcp) return null
  const key = local.toLowerCase().replace(/_v\d+$/, '')
  const ns = namespace.toLowerCase()

  if (ns && ns !== 'builtin' && ns !== 'default') return null

  if (SHELL_TOOLS.has(key)) return 'shell'
  if (FILE_EDIT_TOOLS.has(key)) return 'file-edit'
  if (FILE_READ_TOOLS.has(key)) return 'file-read'
  if (FILE_SEARCH_TOOLS.has(key)) return 'file-search'
  if (WEB_SEARCH_TOOLS.has(key)) return 'web-search'
  if (WEB_FETCH_TOOLS.has(key)) return 'web-fetch'
  if (BROWSER_TOOLS.has(key)) return 'browser'
  if (COMPUTER_TOOLS.has(key)) return 'computer'
  if (CODE_RUN_TOOLS.has(key)) return 'code-run'
  if (MAIL_SEND_TOOLS.has(key)) return 'mail-send'
  if (MAIL_DRAFT_TOOLS.has(key)) return 'mail-draft'
  if (MAIL_READ_TOOLS.has(key)) return 'mail-read'
  if (MEMORY_READ_TOOLS.has(key)) return 'memory-read'
  if (MEMORY_WRITE_TOOLS.has(key)) return 'memory-write'
  if (SCHEDULE_TOOLS.has(key)) return 'schedule'
  return null
}

/**
 * Returns a plain-language localized approval question title for a tool call.
 */
export function formatToolApprovalTitle(toolId, botName = '') {
  const raw = cleanText(toolId)
  const name = cleanText(botName)
  const kind = classifyTool(raw)

  switch (kind) {
    case 'shell':
      return name ? t('Allow {name} to run this command?', { name }) : t('Allow running this command?')
    case 'file-edit':
      return name ? t('Allow {name} to edit this file?', { name }) : t('Allow editing this file?')
    case 'file-read':
      return name ? t('Allow {name} to read files?', { name }) : t('Allow reading files?')
    case 'file-search':
      return name ? t('Allow {name} to search files?', { name }) : t('Allow searching files?')
    case 'web-search':
      return name ? t('Allow {name} to search the web?', { name }) : t('Allow searching the web?')
    case 'web-fetch':
      return name ? t('Allow {name} to fetch a web page?', { name }) : t('Allow fetching a web page?')
    case 'browser':
      return name ? t('Allow {name} to use the browser?', { name }) : t('Allow using the browser?')
    case 'computer':
      return name ? t('Allow {name} to control the computer?', { name }) : t('Allow controlling the computer?')
    case 'code-run':
      return name ? t('Allow {name} to run code?', { name }) : t('Allow running code?')
    case 'mail-send':
      return name ? t('Allow {name} to send an email?', { name }) : t('Allow sending an email?')
    case 'mail-draft':
      return name ? t('Allow {name} to draft an email?', { name }) : t('Allow drafting an email?')
    case 'mail-read':
      return name ? t('Allow {name} to read emails?', { name }) : t('Allow reading emails?')
    case 'memory-read':
      return name ? t('Allow {name} to read memory?', { name }) : t('Allow reading memory?')
    case 'memory-write':
      return name ? t('Allow {name} to update memory?', { name }) : t('Allow updating memory?')
    case 'schedule':
      return name ? t('Allow {name} to manage scheduled tasks?', { name }) : t('Allow managing scheduled tasks?')
    default:
      break
  }

  if (raw) {
    const label = humanizeToolId(raw)
    return name
      ? t('Allow {name} to use {tool}?', { name, tool: label })
      : t('Allow using {tool}?', { tool: label })
  }

  return name
    ? t('Allow {name} to continue?', { name })
    : t('Waiting for approval')
}
