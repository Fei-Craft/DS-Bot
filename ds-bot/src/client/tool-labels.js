// Shared human-readable tool label registry for approval cards and tool surfaces.
// Maps built-in and MCP tool IDs to plain action phrases, formats unknown snake_case
// or namespaced IDs into readable words, and exposes the raw tool ID separately for
// collapsible technical details.
import { t } from './i18n.js'
import { cleanToolText, humanizeToolId, stripToolNamespace } from './tool-id.js'

export { humanizeToolId }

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

/**
 * Extracts the raw tool identifier from an approval object or string.
 */
export function rawToolId(approvalOrTool) {
  if (typeof approvalOrTool === 'string') return cleanToolText(approvalOrTool)
  return cleanToolText(approvalOrTool?.tool) || cleanToolText(approvalOrTool?.toolName)
}

function classifyTool(toolId) {
  const raw = cleanToolText(toolId)
  if (!raw) return null
  const { namespace, local, isMcp } = stripToolNamespace(raw)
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
  const raw = cleanToolText(toolId)
  const name = cleanToolText(botName)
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
