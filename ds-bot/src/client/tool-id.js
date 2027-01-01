// Pure tool-ID formatting helpers shared between eager notification surfaces
// (`approval-notices.js`) and lazy approval card labels (`tool-labels.js`).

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

export function cleanToolText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

/**
 * Strips MCP / namespace prefixes to separate server/namespace from the local tool key.
 *
 * Matches the host contract in `ds-bot/src/host/mcp-calls.js` (`MCP_TOOL`): an MCP
 * server name ends at the first `__`, while the tool name itself may contain `__`
 * (e.g. `mcp__notion__page__delete` -> server `notion`, local tool `page__delete`).
 */
export function stripToolNamespace(toolId) {
  const raw = cleanToolText(toolId)
  if (!raw) return { namespace: '', local: '', isMcp: false }
  // `mcp__server__tool_name` (server ends at first `__`; tool name may contain `__`)
  if (raw.length > 5 && raw.slice(0, 5).toLowerCase() === 'mcp__') {
    const rest = raw.slice(5)
    const sepIdx = rest.indexOf('__')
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
  const raw = cleanToolText(toolId)
  if (!raw) return ''
  const { namespace, local, isMcp } = stripToolNamespace(raw)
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
