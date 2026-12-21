// Automatic deferred MCP tool disclosure (`tool_search` + `mcp_invoke`) with
// per-compaction-window prefix freezing, client-side BM25 search, and lossless
// argument type coercion.
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { carryPrefixReusableCompaction } from './cache-prefix.js'
import { estimateTokens } from './text.js'

export const TOOL_SEARCH_NAME = 'tool_search'
export const MCP_INVOKE_NAME = 'mcp_invoke'
export const DEFERRED_CATALOG_SECTION = 'deferred-mcp-tools'
export const DEFERRED_CATALOG_ORDER = 10312

const DISCOVERY_TOOL_NAMES = new Set([TOOL_SEARCH_NAME, MCP_INVOKE_NAME])

export const DEFAULT_TOOL_SEARCH_CONFIG = Object.freeze({
  enabled: true,
  maxInlineTools: 64,
  maxInlineTokens: 27_500,
  windowRatio: 0.15,
  catalogTokenBudget: 2_000,
  maxSearchResults: 8,
})

const MAX_SEARCH_LIMIT = 20
const MAX_NOTICE_ITEMS = 24
const BM25_K1 = 1.2
const BM25_B = 0.75

const schemaTokenCache = new WeakMap()

export function resolveToolSearchConfig(raw) {
  if (raw === false) return { ...DEFAULT_TOOL_SEARCH_CONFIG, enabled: false }
  if (raw === undefined || raw === null || raw === true || typeof raw !== 'object') {
    return { ...DEFAULT_TOOL_SEARCH_CONFIG }
  }
  const positiveInt = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback)
  const ratio = typeof raw.windowRatio === 'number' && Number.isFinite(raw.windowRatio) && raw.windowRatio > 0 && raw.windowRatio < 1
    ? raw.windowRatio
    : DEFAULT_TOOL_SEARCH_CONFIG.windowRatio
  return {
    enabled: raw.enabled !== false,
    maxInlineTools: positiveInt(raw.maxInlineTools, DEFAULT_TOOL_SEARCH_CONFIG.maxInlineTools),
    maxInlineTokens: positiveInt(raw.maxInlineTokens, DEFAULT_TOOL_SEARCH_CONFIG.maxInlineTokens),
    windowRatio: ratio,
    catalogTokenBudget: positiveInt(raw.catalogTokenBudget, DEFAULT_TOOL_SEARCH_CONFIG.catalogTokenBudget),
    maxSearchResults: Math.min(MAX_SEARCH_LIMIT, positiveInt(raw.maxSearchResults, DEFAULT_TOOL_SEARCH_CONFIG.maxSearchResults)),
  }
}

export function isDeferredCandidateTool(tool) {
  const name = typeof tool === 'string' ? tool : tool?.name
  return typeof name === 'string' && name.startsWith('mcp__')
}

export function isDiscoveryToolName(name) {
  return DISCOVERY_TOOL_NAMES.has(name)
}

export function parseMcpToolName(name) {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) {
    return { server: 'mcp', tool: String(name ?? '') }
  }
  const rest = name.slice(5)
  const sep = rest.indexOf('__')
  if (sep <= 0) return { server: rest || 'mcp', tool: rest || name }
  return {
    server: rest.slice(0, sep),
    tool: rest.slice(sep + 2) || rest,
  }
}

export function estimateToolSchemaTokens(tool) {
  if (tool === null || typeof tool !== 'object') return 0
  const cached = schemaTokenCache.get(tool)
  if (cached !== undefined) return cached
  let serialized = ''
  try {
    serialized = JSON.stringify({
      name: tool.name ?? '',
      description: tool.description ?? '',
      parameters: tool.parameters ?? {},
    })
  } catch {
    serialized = `${tool.name ?? ''} ${tool.description ?? ''}`
  }
  const tokens = estimateTokens(serialized)
  schemaTokenCache.set(tool, tokens)
  return tokens
}

export function shouldDeferMcpTools(mcpTools, { windowTokens, config = DEFAULT_TOOL_SEARCH_CONFIG } = {}) {
  const cfg = resolveToolSearchConfig(config)
  if (!cfg.enabled || !Array.isArray(mcpTools) || mcpTools.length === 0) return false
  if (mcpTools.length > cfg.maxInlineTools) return true
  const tokenBudget = Number.isInteger(windowTokens) && windowTokens > 0
    ? Math.min(cfg.maxInlineTokens, Math.floor(windowTokens * cfg.windowRatio))
    : cfg.maxInlineTokens
  let totalTokens = 0
  for (const tool of mcpTools) {
    totalTokens += estimateToolSchemaTokens(tool)
    if (totalTokens > tokenBudget) return true
  }
  return false
}

// Groups deferred MCP tools by server under a strict token budget. Each server
// appears either with every tool name or as a one-line tool count so a partial
// listing never misleads the model into thinking unlisted tools are absent.
export function buildDeferredCatalog(mcpTools, { tokenBudget = DEFAULT_TOOL_SEARCH_CONFIG.catalogTokenBudget } = {}) {
  if (!Array.isArray(mcpTools) || mcpTools.length === 0) return ''
  const byServer = new Map()
  for (const tool of mcpTools) {
    if (!isDeferredCandidateTool(tool)) continue
    const { server, tool: shortName } = parseMcpToolName(tool.name)
    let list = byServer.get(server)
    if (list === undefined) byServer.set(server, list = [])
    list.push(shortName)
  }
  if (byServer.size === 0) return ''

  const header = '# Deferred MCP tools\nThe MCP tools below are deferred to keep context lean. Call `tool_search` to inspect parameter schemas and `mcp_invoke` to run any tool:'
  const rows = [...byServer.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([server, names]) => {
      const sorted = [...new Set(names)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      const fullLine = `- ${server} (${sorted.length}): ${sorted.join(', ')}`
      const collapsedLine = `- ${server}: ${sorted.length} tools (use tool_search with server="${server}")`
      return {
        server,
        fullLine,
        collapsedLine,
        fullTokens: estimateTokens(fullLine),
        collapsedTokens: estimateTokens(collapsedLine),
        collapsed: false,
      }
    })

  const budget = Math.max(120, Math.floor(tokenBudget))
  const headerTokens = estimateTokens(header)
  let totalTokens = headerTokens + rows.reduce((sum, row) => sum + row.fullTokens, 0)

  while (totalTokens > budget) {
    let victim = null
    let bestSaving = 0
    for (const row of rows) {
      if (row.collapsed) continue
      const saving = row.fullTokens - row.collapsedTokens
      if (saving > bestSaving) {
        bestSaving = saving
        victim = row
      }
    }
    if (victim === null) break
    victim.collapsed = true
    totalTokens -= bestSaving
  }

  return [header, ...rows.map(row => (row.collapsed ? row.collapsedLine : row.fullLine))].join('\n')
}

const CJK_RUN_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g
const ASCII_WORD_RE = /[A-Za-z0-9]+/g

export function tokenizeForSearch(text) {
  const input = String(text ?? '')
  if (input === '') return []
  const tokens = []
  for (const match of input.matchAll(ASCII_WORD_RE)) {
    const raw = match[0]
    const lower = raw.toLowerCase()
    tokens.push(lower)
    // Split camelCase / PascalCase / alphanumeric boundaries so `listIssues` matches `list` and `issues`.
    const parts = raw
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
    if (parts.length > 1) {
      for (const part of parts) tokens.push(part)
    }
  }
  for (const match of input.matchAll(CJK_RUN_RE)) {
    const run = match[0]
    for (let i = 0; i < run.length; i += 1) {
      tokens.push(run[i])
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2))
    }
  }
  return tokens
}

function extractParameterText(parameters) {
  if (parameters === null || typeof parameters !== 'object') return ''
  const parts = []
  const seen = new Set()
  const walk = (node, depth) => {
    if (node === null || typeof node !== 'object' || depth > 4 || seen.has(node)) return
    seen.add(node)
    if (typeof node.description === 'string' && node.description !== '') parts.push(node.description)
    if (node.properties && typeof node.properties === 'object') {
      for (const [key, prop] of Object.entries(node.properties)) {
        parts.push(key)
        walk(prop, depth + 1)
      }
    }
    if (node.items && typeof node.items === 'object') walk(node.items, depth + 1)
  }
  walk(parameters, 0)
  return parts.join(' ')
}

function buildSearchDoc(tool) {
  const { server, tool: shortName } = parseMcpToolName(tool.name)
  const tf = new Map()
  const addWeighted = (text, weight) => {
    for (const token of tokenizeForSearch(text)) {
      tf.set(token, (tf.get(token) ?? 0) + weight)
    }
  }
  addWeighted(shortName, 3)
  addWeighted(tool.name, 1.5)
  addWeighted(server, 2)
  addWeighted(tool.description ?? '', 1.5)
  addWeighted(extractParameterText(tool.parameters), 1)
  let length = 0
  for (const weight of tf.values()) length += weight
  return { tool, server, shortName, tf, length: Math.max(1, length) }
}

export function searchDeferredTools(mcpTools, { query = '', server, limit = DEFAULT_TOOL_SEARCH_CONFIG.maxSearchResults, offset = 0 } = {}) {
  const safeLimit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_TOOL_SEARCH_CONFIG.maxSearchResults))
  const safeOffset = Math.max(0, Number.isInteger(offset) ? offset : 0)
  const serverFilter = typeof server === 'string' && server.trim() !== '' ? server.trim().toLowerCase() : ''

  const pool = (Array.isArray(mcpTools) ? mcpTools : [])
    .filter(isDeferredCandidateTool)
    .filter(tool => !serverFilter || parseMcpToolName(tool.name).server.toLowerCase() === serverFilter)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const trimmedQuery = String(query ?? '').trim()
  if (trimmedQuery === '') {
    return {
      total: pool.length,
      offset: safeOffset,
      limit: safeLimit,
      matches: pool.slice(safeOffset, safeOffset + safeLimit),
    }
  }

  const lowerQuery = trimmedQuery.toLowerCase()
  const docs = pool.map(buildSearchDoc)
  const exact = docs.filter(doc => doc.tool.name.toLowerCase() === lowerQuery || doc.shortName.toLowerCase() === lowerQuery)
  if (exact.length === 1 && safeOffset === 0) {
    return {
      total: 1,
      offset: 0,
      limit: safeLimit,
      matches: [exact[0].tool],
    }
  }

  const queryTokens = [...new Set(tokenizeForSearch(trimmedQuery))]
  if (queryTokens.length === 0) {
    return {
      total: pool.length,
      offset: safeOffset,
      limit: safeLimit,
      matches: pool.slice(safeOffset, safeOffset + safeLimit),
    }
  }

  const docCount = docs.length
  const avgLen = docs.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, docCount)
  const df = new Map()
  for (const token of queryTokens) {
    let count = 0
    for (const doc of docs) if (doc.tf.has(token)) count += 1
    df.set(token, count)
  }

  const scored = []
  for (const doc of docs) {
    let score = 0
    if (doc.tool.name.toLowerCase() === lowerQuery || doc.shortName.toLowerCase() === lowerQuery) {
      score += 100
    } else if (doc.tool.name.toLowerCase().includes(lowerQuery) || doc.shortName.toLowerCase().includes(lowerQuery)) {
      score += 15
    }
    for (const token of queryTokens) {
      const freq = doc.tf.get(token) ?? 0
      if (freq === 0) continue
      const n = df.get(token) ?? 0
      const idf = Math.log(1 + (docCount - n + 0.5) / (n + 0.5))
      score += idf * ((freq * (BM25_K1 + 1)) / (freq + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / avgLen))))
    }
    if (score > 0) scored.push({ doc, score })
  }

  scored.sort((a, b) => b.score - a.score || (a.doc.tool.name < b.doc.tool.name ? -1 : a.doc.tool.name > b.doc.tool.name ? 1 : 0))
  return {
    total: scored.length,
    offset: safeOffset,
    limit: safeLimit,
    matches: scored.slice(safeOffset, safeOffset + safeLimit).map(item => item.doc.tool),
  }
}

export function formatSearchResult({ total, offset, limit, matches, query, server }) {
  if (matches.length === 0) {
    const scope = server ? ` in server "${server}"` : ''
    return query
      ? `No deferred MCP tools matched "${query}"${scope}. Check the Deferred MCP tools catalog or retry with broader keywords.`
      : `No deferred MCP tools found${scope}.`
  }
  const showingEnd = Math.min(total, offset + matches.length)
  const header = `Found ${total} deferred MCP tool${total === 1 ? '' : 's'} (showing ${offset + 1}-${showingEnd}; call mcp_invoke with the exact tool name and arguments):`
  const entries = matches.map(tool => {
    const schemaJson = JSON.stringify(tool.parameters ?? { type: 'object', properties: {} })
    const desc = String(tool.description ?? '').replace(/\s+/g, ' ').trim()
    return [
      `## ${tool.name}`,
      ...(desc ? [desc] : []),
      `parameters: ${schemaJson}`,
    ].join('\n')
  })
  const footer = showingEnd < total
    ? `\n(${total - showingEnd} more available — pass offset: ${showingEnd}, limit: ${limit} to page further.)`
    : ''
  return `${header}\n\n${entries.join('\n\n')}${footer}`
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const STRICT_INT_RE = /^[+-]?\d+$/
const STRICT_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

function resolveLocalRef(root, schema, seen = new Set()) {
  if (!isPlainObject(schema) || typeof schema.$ref !== 'string' || !schema.$ref.startsWith('#/')) return schema
  if (seen.has(schema.$ref)) return schema
  seen.add(schema.$ref)
  const parts = schema.$ref.slice(2).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cursor = root
  for (const part of parts) {
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, part)) return schema
    cursor = cursor[part]
  }
  return isPlainObject(cursor) ? resolveLocalRef(root, cursor, seen) : schema
}

function matchesSchemaType(value, type) {
  if (type === 'string') return typeof value === 'string'
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value)
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'array') return Array.isArray(value)
  if (type === 'object') return isPlainObject(value)
  if (type === 'null') return value === null
  return false
}

// Lossless round-trip type coercion for arguments passed through `mcp_invoke`
// without an inline provider JSON Schema. Refuses lossy coercions (such as
// >53-bit integer strings or non-boolean strings) so identifiers never corrupt.
export function coerceArgumentsForSchema(value, schema, root = schema, depth = 0) {
  if (depth > 12 || !isPlainObject(schema)) return value
  const resolved = resolveLocalRef(root, schema)
  if (!isPlainObject(resolved)) return value

  const union = Array.isArray(resolved.anyOf)
    ? resolved.anyOf
    : Array.isArray(resolved.oneOf)
      ? resolved.oneOf
      : null
  if (union !== null) {
    for (const branch of union) {
      const b = resolveLocalRef(root, branch)
      const types = Array.isArray(b?.type) ? b.type : (typeof b?.type === 'string' ? [b.type] : [])
      if (types.some(t => matchesSchemaType(value, t))) {
        return coerceArgumentsForSchema(value, b, root, depth + 1)
      }
    }
    for (const branch of union) {
      const b = resolveLocalRef(root, branch)
      const coerced = coerceArgumentsForSchema(value, b, root, depth + 1)
      if (coerced !== value) return coerced
    }
    return value
  }

  const rawTypes = Array.isArray(resolved.type)
    ? resolved.type
    : (typeof resolved.type === 'string' ? [resolved.type] : [])
  const types = rawTypes.length > 0
    ? rawTypes
    : (resolved.properties ? ['object'] : resolved.items ? ['array'] : [])

  if (types.some(t => matchesSchemaType(value, t))) {
    if (Array.isArray(value) && resolved.items) {
      let changed = false
      const next = value.map(item => {
        const coerced = coerceArgumentsForSchema(item, resolved.items, root, depth + 1)
        if (coerced !== item) changed = true
        return coerced
      })
      return changed ? next : value
    }
    if (isPlainObject(value) && (resolved.properties || isPlainObject(resolved.additionalProperties))) {
      let changed = false
      const next = {}
      for (const [key, propVal] of Object.entries(value)) {
        const propSchema = resolved.properties && Object.hasOwn(resolved.properties, key)
          ? resolved.properties[key]
          : (isPlainObject(resolved.additionalProperties) ? resolved.additionalProperties : undefined)
        const coerced = propSchema ? coerceArgumentsForSchema(propVal, propSchema, root, depth + 1) : propVal
        if (coerced !== propVal) changed = true
        next[key] = coerced
      }
      return changed ? next : value
    }
    return value
  }

  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (types.includes('integer') && STRICT_INT_RE.test(trimmed)) {
      const parsed = Number(trimmed)
      if (Number.isSafeInteger(parsed)) return parsed
    }
    if (types.includes('number') && STRICT_NUM_RE.test(trimmed)) {
      const parsed = Number(trimmed)
      if (Number.isFinite(parsed) && (!STRICT_INT_RE.test(trimmed) || Number.isSafeInteger(parsed))) {
        return parsed
      }
    }
    if (types.includes('boolean')) {
      const lower = trimmed.toLowerCase()
      if (lower === 'true') return true
      if (lower === 'false') return false
    }
    if (types.includes('null') && trimmed.toLowerCase() === 'null') {
      return null
    }
    if (types.includes('array') && trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return coerceArgumentsForSchema(parsed, resolved, root, depth + 1)
      } catch { /* keep raw string so validator reports exact error */ }
    }
    if (types.includes('object') && trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (isPlainObject(parsed)) return coerceArgumentsForSchema(parsed, resolved, root, depth + 1)
      } catch { /* keep raw string so validator reports exact error */ }
    }
  }

  // Unwrap single-key object-wrapped arrays such as `{ items: [...] }`.
  if (types.includes('array') && isPlainObject(value)) {
    const keys = Object.keys(value)
    if (keys.length === 1 && Array.isArray(value[keys[0]])) {
      return coerceArgumentsForSchema(value[keys[0]], resolved, root, depth + 1)
    }
  }

  return value
}

export function formatCatalogDeltaNotice(prevNames, nextTools) {
  const nextNames = new Set((nextTools ?? []).filter(isDeferredCandidateTool).map(tool => tool.name))
  const added = [...nextNames].filter(name => !prevNames.has(name)).sort()
  const removed = [...prevNames].filter(name => !nextNames.has(name)).sort()
  if (added.length === 0 && removed.length === 0) return null

  const summarize = (names) => {
    if (names.length <= MAX_NOTICE_ITEMS) return names.join(', ')
    return `${names.slice(0, MAX_NOTICE_ITEMS).join(', ')} (+${names.length - MAX_NOTICE_ITEMS} more)`
  }
  const lines = ['[MCP tool availability updated in this session — prefix catalog stays frozen until next compaction]']
  if (added.length > 0) lines.push(`- Added (searchable via tool_search): ${summarize(added)}`)
  if (removed.length > 0) lines.push(`- Removed (no longer callable): ${summarize(removed)}`)
  return lines.join('\n')
}

function insertDeferredSection(sections, catalogText) {
  if (!Array.isArray(sections) || !catalogText) return sections
  if (sections.some(section => section?.name === DEFERRED_CATALOG_SECTION)) return sections
  const entry = {
    name: DEFERRED_CATALOG_SECTION,
    order: DEFERRED_CATALOG_ORDER,
    interpolate: false,
    text: catalogText,
  }
  const next = sections.slice()
  const afterPacks = next.findIndex(section => section?.name === 'feature-packs')
  if (afterPacks >= 0) {
    next.splice(afterPacks + 1, 0, entry)
    return next
  }
  const beforeMemory = next.findIndex(section => section?.name === 'bot-memory')
  if (beforeMemory >= 0) {
    next.splice(beforeMemory, 0, entry)
    return next
  }
  next.push(entry)
  return next
}

export function install(rt) {
  const { ctx, config = {} } = rt
  const cfg = resolveToolSearchConfig(config.toolSearch)
  const windows = new Map()
  const pendingNotices = new Map()

  const clearSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    windows.delete(sessionId)
    pendingNotices.delete(sessionId)
  }

  const getEpoch = (sessionId) => rt.contextRuntime?.epochOf?.(sessionId) ?? 0

  const isCodeModeActive = (sessionId) => {
    const mode = rt.codeModeFor?.(sessionId)
    return mode === 'hybrid' || mode === 'script' || mode === 'code-only'
  }

  const isEligibleSession = (sessionId, agent) => {
    if (!cfg.enabled || typeof sessionId !== 'string' || sessionId === '') return false
    if (!rt.isBotSession?.(sessionId)) return false
    if (rt.contextRuntime?.isLocal?.(agent?.session ?? sessionId) === true) return false
    if (isCodeModeActive(sessionId)) return false
    return true
  }

  const pipeline = typeof ctx?.tools?.executable === 'function' && typeof ctx?.waterfall === 'function'
    ? new ToolExecutionPipeline(ctx, {
        get: (toolName, scope, toolSet) => ctx.tools.executable(toolName, scope, toolSet),
      })
    : null

  const toolSearchDef = defineTool({
    name: TOOL_SEARCH_NAME,
    description: 'Search deferred MCP tools by keyword or list tools for an MCP server. Returns matching tool names and parameter schemas for use with mcp_invoke.',
    parameters: {
      query: { type: 'string', description: 'Keywords or exact tool name to search across deferred MCP tool names, descriptions, and parameters.' },
      server: { type: 'string', description: 'Optional MCP server name to filter or browse all tools from that server.' },
      limit: { type: 'integer', description: 'Maximum results to return (default 8, max 20).' },
      offset: { type: 'integer', description: 'Result offset for pagination (default 0).' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute(args, exec) {
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
      const win = typeof sessionId === 'string' ? windows.get(sessionId) : undefined
      const liveTools = win ? [...win.liveTools.values()] : []
      if (liveTools.length === 0) {
        return 'No deferred MCP tools are active in this session.'
      }
      const result = searchDeferredTools(liveTools, {
        query: args?.query ?? '',
        server: args?.server,
        limit: args?.limit ?? cfg.maxSearchResults,
        offset: args?.offset ?? 0,
      })
      return formatSearchResult({
        ...result,
        query: args?.query ?? '',
        server: args?.server,
      })
    },
  })

  const mcpInvokeDef = defineTool({
    name: MCP_INVOKE_NAME,
    description: 'Invoke a deferred MCP tool discovered via tool_search using its exact mcp__<server>__<tool> name and JSON arguments.',
    parameters: {
      name: { type: 'string', required: true, description: 'Exact deferred MCP tool name (mcp__<server>__<tool>).' },
      arguments: { type: 'object', additionalProperties: true, description: 'Arguments object matching the tool parameter schema.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        if (value && Array.isArray(value.blocks)) return value.blocks
        if (typeof value === 'string') return [{ type: 'text', text: value }]
        return [{ type: 'text', text: JSON.stringify(value ?? '') }]
      },
    },
    async execute(args, exec) {
      const toolName = String(args?.name ?? '').trim()
      if (!isDeferredCandidateTool(toolName)) {
        throw new Error(`mcp_invoke only invokes deferred mcp__* tools; "${toolName || '(empty)'}" is not an MCP tool.`)
      }
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
      const win = typeof sessionId === 'string' ? windows.get(sessionId) : undefined
      const schema = win?.liveTools?.get(toolName)
      if (schema === undefined) {
        throw new Error(`MCP tool "${toolName}" is not currently available in this session. Call tool_search to check available tools.`)
      }
      let rawArgs = {}
      if (isPlainObject(args?.arguments)) {
        rawArgs = args.arguments
      } else if (typeof args?.arguments === 'string') {
        const trimmed = args.arguments.trim()
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
          try {
            const parsed = JSON.parse(trimmed)
            if (isPlainObject(parsed)) rawArgs = parsed
          } catch { /* let downstream schema validation report malformed arguments */ }
        }
      }
      const coercedArgs = coerceArgumentsForSchema(rawArgs, schema.parameters)

      const nestedExec = {
        callId: `${exec?.callId ?? 'call'}:mcp`,
        parent: exec?.callId,
        rootCallId: exec?.rootCallId ?? exec?.callId,
        name: toolName,
        arguments: coercedArgs,
        ...(exec?.agent === undefined ? {} : { agent: exec.agent }),
        ...(exec?.toolSet === undefined ? {} : { toolSet: exec.toolSet }),
        ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
      }

      if (pipeline !== null) {
        const prepared = await pipeline.prepare(nestedExec)
        let outcome
        if (prepared.kind === 'dispatch') {
          const dispatched = await pipeline.dispatch(prepared.exec)
          outcome = { ...dispatched, exec: prepared.exec }
        } else {
          outcome = { kind: prepared.kind, exec: prepared.exec, result: prepared.result }
        }
        const completed = await pipeline.complete(outcome.exec, outcome)
        for (const extra of completed.additionalContexts ?? []) exec?.deferContext?.(extra)
        if (completed.concludesTurn) exec?.concludeTurn?.()
        if (completed.isError) {
          const errText = Array.isArray(completed.content)
            ? completed.content.filter(b => b?.type === 'text').map(b => b.text).join('\n')
            : String(completed.error?.message ?? 'MCP tool execution failed')
          throw new Error(errText || 'MCP tool execution failed')
        }
        return { blocks: Array.isArray(completed.content) ? completed.content : [{ type: 'text', text: String(completed.content ?? '') }] }
      }

      const executable = ctx?.tools?.executable?.(toolName, exec?.agent, exec?.toolSet)
      if (typeof executable?.execute !== 'function') {
        throw new Error(`MCP tool "${toolName}" is no longer executable in this session.`)
      }
      const value = await executable.execute(coercedArgs, nestedExec)
      if (Array.isArray(value)) return { blocks: value }
      if (value && typeof value === 'object' && Array.isArray(value.content)) return { blocks: value.content }
      return { blocks: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value ?? '') }] }
    },
  })

  rt.teamTools.push(toolSearchDef, mcpInvokeDef)
  rt.isToolSearchActive = (sessionId) => typeof sessionId === 'string' && windows.get(sessionId)?.deferred === true
  rt.consumeToolSearchNotice = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const notice = pendingNotices.get(sessionId)
    if (notice === undefined) return undefined
    pendingNotices.delete(sessionId)
    return notice
  }

  const discoverySchemas = () => [
    {
      name: TOOL_SEARCH_NAME,
      description: toolSearchDef.description,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords or exact tool name to search across deferred MCP tool names, descriptions, and parameters.' },
          server: { type: 'string', description: 'Optional MCP server name to filter or browse all tools from that server.' },
          limit: { type: 'integer', description: 'Maximum results to return (default 8, max 20).' },
          offset: { type: 'integer', description: 'Result offset for pagination (default 0).' },
        },
      },
    },
    {
      name: MCP_INVOKE_NAME,
      description: mcpInvokeDef.description,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact deferred MCP tool name (mcp__<server>__<tool>).' },
          arguments: { type: 'object', additionalProperties: true, description: 'Arguments object matching the tool parameter schema.' },
        },
        required: ['name'],
      },
    },
  ]

  ctx.on('system-prompt/assemble', async function deferMcpTools(_assembly, context, next) {
    const assembled = await next()
    const agent = context?.agent
    const sessionId = agent?.session?.id ?? agent?.id
    if (assembled === null || typeof assembled !== 'object' || !Array.isArray(assembled.tools)) return assembled

    if (!isEligibleSession(sessionId, agent)) {
      const wasActive = windows.get(sessionId)?.deferred === true
      clearSession(sessionId)
      if (wasActive) rt.syncScopedSession?.(sessionId)
      const stripped = assembled.tools.filter(tool => !isDiscoveryToolName(tool?.name))
      return stripped.length === assembled.tools.length ? assembled : { ...assembled, tools: stripped }
    }

    const mcpTools = assembled.tools.filter(isDeferredCandidateTool)
    const epoch = getEpoch(sessionId)
    let win = windows.get(sessionId)
    const wasDeferred = win?.deferred === true

    if (win === undefined || win.epoch !== epoch) {
      let windowTokens
      try {
        const resolved = await rt.contextRuntime?.resolveWindow?.(agent?.session ?? sessionId, { cacheMs: 60_000 })
        windowTokens = resolved?.window
      } catch { /* fall back to fixed maxInlineTokens */ }
      const deferred = shouldDeferMcpTools(mcpTools, { windowTokens, config: cfg })
      win = {
        epoch,
        deferred,
        catalogText: deferred ? buildDeferredCatalog(mcpTools, { tokenBudget: cfg.catalogTokenBudget }) : '',
        liveTools: new Map(mcpTools.map(tool => [tool.name, tool])),
        announcedNames: new Set(mcpTools.map(tool => tool.name)),
      }
      windows.set(sessionId, win)
      pendingNotices.delete(sessionId)
    } else {
      win.liveTools = new Map(mcpTools.map(tool => [tool.name, tool]))
      if (win.deferred) {
        const delta = formatCatalogDeltaNotice(win.announcedNames, mcpTools)
        if (delta !== null) {
          const prev = pendingNotices.get(sessionId)
          pendingNotices.set(sessionId, prev ? `${prev}\n${delta}` : delta)
          win.announcedNames = new Set(mcpTools.map(tool => tool.name))
        }
      }
    }

    if (win.deferred !== wasDeferred) rt.syncScopedSession?.(sessionId)

    if (!win.deferred) {
      const stripped = assembled.tools.filter(tool => !isDiscoveryToolName(tool?.name))
      return stripped.length === assembled.tools.length ? assembled : { ...assembled, tools: stripped }
    }

    const tools = assembled.tools.filter(tool => !isDeferredCandidateTool(tool))
    const present = new Set(tools.map(tool => tool?.name))
    for (const schema of discoverySchemas()) {
      if (!present.has(schema.name)) tools.push(schema)
    }
    const sections = insertDeferredSection(assembled.sections, win.catalogText)
    return { ...assembled, tools, sections }
  }, { prepend: true })

  ctx.on('llm/stream', function filterDeferredMcpTools(options, next) {
    if (rt.isCacheAffinityRewritten?.(options) || !Array.isArray(options.tools)) return next()
    const sessionId = rt.originalSessionId?.(options) ?? options.sessionId
    const win = typeof sessionId === 'string' ? windows.get(sessionId) : undefined
    const deferred = win?.deferred === true && isEligibleSession(sessionId)
    const filtered = deferred
      ? options.tools.filter(tool => !isDeferredCandidateTool(tool))
      : options.tools.filter(tool => !isDiscoveryToolName(tool?.name))
    if (filtered.length === options.tools.length) return next()
    return ctx.llm.stream(carryPrefixReusableCompaction(options, { ...options, tools: filtered }))
  })

  ctx.on('session/event', function resetToolSearchOnCompaction(session, event) {
    if (event?.type === 'compaction/summary') clearSession(session?.id)
  })
  ctx.on('agent/disposed', ({ agent } = {}) => clearSession(agent?.session?.id ?? agent?.id))
  ctx.on('workspace/session-archived', ({ sessionId } = {}) => clearSession(sessionId))
  rt.onSessionReleased?.((sessionId) => clearSession(sessionId))
  ctx.effect(() => () => {
    windows.clear()
    pendingNotices.clear()
  }, 'ds-bot: tool search')
}
