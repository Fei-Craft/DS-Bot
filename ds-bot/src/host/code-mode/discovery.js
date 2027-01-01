import { createHash } from 'node:crypto'
import {
  buildBindings,
  classifyToolNamespace,
  renderDeltaBindings,
} from './sdk-gen.js'
import { resolveRef } from './schema-helpers.js'

export { classifyToolNamespace }

const MAX_SHORT_DESC_CHARS = 120
const DEFAULT_SEARCH_LIMIT = 12
const DEFAULT_SAMPLES_PER_NS = 4

// Preserves original tool metadata (full description, etc.) for describeToolCatalog
// while keeping public catalog entries compact and exact in shape.
const CATALOG_TOOL_META = new WeakMap()

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function toolNameOf(tool) {
  return typeof tool === 'string' ? tool : (typeof tool?.name === 'string' ? tool.name : '')
}

function truncateShort(raw, maxChars = MAX_SHORT_DESC_CHARS) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= maxChars) return text

  const window = text.slice(0, maxChars)
  const minCut = Math.floor(maxChars * 0.45)

  for (let i = window.length - 1; i >= minCut; i--) {
    const ch = window[i]
    if (ch === '。' || ch === '！' || ch === '？') {
      return window.slice(0, i + 1).trim()
    }
    if ((ch === '.' || ch === '!' || ch === '?') && (i === window.length - 1 || window[i + 1] === ' ')) {
      return window.slice(0, i + 1).trim()
    }
  }

  const lastSpace = window.lastIndexOf(' ', maxChars - 1)
  if (lastSpace >= minCut) return `${window.slice(0, lastSpace).trim()}…`
  return `${window.slice(0, maxChars - 1).trim()}…`
}

function tokenize(text) {
  const matches = String(text ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .match(/[a-z0-9]+|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g)
  return matches ? matches.filter(Boolean) : []
}

function leafOfDotPath(dotPath) {
  const idx = dotPath.lastIndexOf('.')
  return idx >= 0 ? dotPath.slice(idx + 1) : dotPath
}

function isCatalogArray(items) {
  return (
    Array.isArray(items) &&
    items.length > 0 &&
    typeof items[0]?.dotPath === 'string' &&
    typeof items[0]?.namespace === 'string'
  )
}

const MAX_SEARCH_TEXT_CHARS = 4096

function collectSchemaText(schema, root, parts, seen, budget) {
  if (!schema || typeof schema !== 'object' || seen.has(schema) || budget.chars >= MAX_SEARCH_TEXT_CHARS) return
  seen.add(schema)
  const pushPart = (text) => {
    if (budget.chars >= MAX_SEARCH_TEXT_CHARS) return
    const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim()
    if (!cleaned) return
    const remaining = MAX_SEARCH_TEXT_CHARS - budget.chars
    const slice = cleaned.length > remaining ? cleaned.slice(0, remaining) : cleaned
    parts.push(slice)
    budget.chars += slice.length + 1
  }
  if (typeof schema.$ref === 'string') {
    const target = resolveRef(schema.$ref, root)
    if (target && typeof target === 'object') collectSchemaText(target, root, parts, seen, budget)
  }
  if (typeof schema.description === 'string') pushPart(schema.description)
  if (typeof schema.const === 'string') pushPart(schema.const)
  if (Array.isArray(schema.enum)) {
    for (const val of schema.enum) {
      if (budget.chars >= MAX_SEARCH_TEXT_CHARS) break
      if (typeof val === 'string') pushPart(val)
    }
  }
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [k, v] of Object.entries(schema.properties)) {
      if (budget.chars >= MAX_SEARCH_TEXT_CHARS) break
      pushPart(k)
      collectSchemaText(v, root, parts, seen, budget)
    }
  }
  if (schema.items && typeof schema.items === 'object') {
    for (const item of Array.isArray(schema.items) ? schema.items : [schema.items]) {
      if (budget.chars >= MAX_SEARCH_TEXT_CHARS) break
      collectSchemaText(item, root, parts, seen, budget)
    }
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(schema[key])) {
      for (const branch of schema[key]) {
        if (budget.chars >= MAX_SEARCH_TEXT_CHARS) break
        collectSchemaText(branch, root, parts, seen, budget)
      }
    }
  }
}

function extractToolSearchText(rawDesc, schema) {
  const parts = []
  const budget = { chars: 0 }
  const maxDescBudget = Math.floor(MAX_SEARCH_TEXT_CHARS / 2)
  if (typeof rawDesc === 'string') {
    const cleaned = rawDesc.replace(/\s+/g, ' ').trim()
    if (cleaned) {
      const slice = cleaned.length > maxDescBudget ? cleaned.slice(0, maxDescBudget) : cleaned
      parts.push(slice)
      budget.chars += slice.length + 1
    }
  }
  if (schema && typeof schema === 'object') collectSchemaText(schema, schema, parts, new Set(), budget)
  return parts.join(' ')
}

export function buildToolCatalog(tools, { bindings } = {}) {
  const list = Array.isArray(tools) ? tools : []
  const toolMap = new Map()
  for (const tool of list) {
    const name = toolNameOf(tool)
    if (name) toolMap.set(name, tool)
  }

  const resolvedBindings = Array.isArray(bindings)
    ? bindings.slice().sort((a, b) => cmpCodeUnit(a.dotPath, b.dotPath))
    : buildBindings(list)

  const catalog = []
  for (const binding of resolvedBindings) {
    const rawTool = toolMap.get(binding.toolName)
    const rawDesc = typeof rawTool?.description === 'string' ? rawTool.description : ''
    const schema = rawTool?.parameters && typeof rawTool.parameters === 'object'
      ? rawTool.parameters
      : null

    const entry = {
      name: binding.toolName,
      dotPath: binding.dotPath,
      namespace: classifyToolNamespace(binding.toolName),
      summary: truncateShort(rawDesc, MAX_SHORT_DESC_CHARS),
      schema,
    }
    CATALOG_TOOL_META.set(entry, {
      description: rawDesc,
      parameters: schema,
      outputSchema: rawTool?.outputSchema ?? rawTool?.output?.schema ?? null,
      path: binding.path,
      searchText: extractToolSearchText(rawDesc, schema),
    })
    catalog.push(entry)
  }

  catalog.sort((a, b) => cmpCodeUnit(a.dotPath, b.dotPath))
  return catalog
}

export function buildAllToolsList(catalog) {
  const list = Array.isArray(catalog) ? catalog : []
  return list
    .map(entry => ({
      name: entry.name,
      path: entry.dotPath,
      namespace: entry.namespace,
      description: truncateShort(entry.summary, MAX_SHORT_DESC_CHARS),
    }))
    .sort((a, b) => cmpCodeUnit(a.path, b.path))
}

export function buildToolSearchTexts(catalog) {
  const texts = Object.create(null)
  for (const entry of Array.isArray(catalog) ? catalog : []) {
    const meta = CATALOG_TOOL_META.get(entry)
    const text = meta?.searchText ?? entry.summary ?? ''
    if (text) texts[entry.name] = text
  }
  return texts
}

function matchesNamespaceFilter(entryNamespace, filter) {
  if (!filter) return true
  const ns = String(filter).trim().toLowerCase()
  if (!ns) return true
  const entryLower = String(entryNamespace ?? '').toLowerCase()
  if (entryLower === ns || entryLower.startsWith(`${ns}.`)) return true
  if (!ns.includes('.') && entryLower === `mcp.${ns}`) return true
  return false
}

function scoreCatalogEntry(entry, rawQuery, queryTokens) {
  const meta = CATALOG_TOOL_META.get(entry)
  const nameLower = entry.name.toLowerCase()
  const pathLower = entry.dotPath.toLowerCase()
  const leafLower = leafOfDotPath(pathLower)
  const nsLower = entry.namespace.toLowerCase()
  const fullText = meta?.searchText ?? entry.summary ?? ''
  const summaryLower = String(fullText).toLowerCase()

  let score = 0
  if (nameLower === rawQuery || pathLower === rawQuery) score += 1000
  else if (leafLower === rawQuery) score += 600
  else if (nsLower === rawQuery || (!rawQuery.includes('.') && nsLower === `mcp.${rawQuery}`)) score += 400
  else if (nameLower.startsWith(rawQuery) || pathLower.startsWith(rawQuery) || leafLower.startsWith(rawQuery)) score += 300
  else if (nsLower.startsWith(rawQuery)) score += 200
  else if (nameLower.includes(rawQuery) || pathLower.includes(rawQuery)) score += 150
  else if (summaryLower.includes(rawQuery)) score += 80

  if (queryTokens.length > 0) {
    const idTokens = new Set([...tokenize(entry.name), ...tokenize(entry.dotPath)])
    const nsTokens = new Set(tokenize(entry.namespace))
    const summaryTokens = new Set(tokenize(fullText))
    const idTokenList = [...idTokens]
    const summaryTokenList = [...summaryTokens]

    let matchedTokenCount = 0
    for (const token of queryTokens) {
      let tokenScore = 0
      if (idTokens.has(token)) tokenScore = Math.max(tokenScore, 100)
      else if (idTokenList.some(t => t.startsWith(token))) tokenScore = Math.max(tokenScore, 70)
      else if (nameLower.includes(token) || pathLower.includes(token)) tokenScore = Math.max(tokenScore, 40)

      if (nsTokens.has(token)) tokenScore = Math.max(tokenScore, 60)
      else if (nsLower.startsWith(token)) tokenScore = Math.max(tokenScore, 35)

      if (summaryTokens.has(token)) tokenScore = Math.max(tokenScore, 25)
      else if (summaryTokenList.some(t => t.startsWith(token))) tokenScore = Math.max(tokenScore, 20)
      else if (summaryLower.includes(token)) tokenScore = Math.max(tokenScore, 10)

      if (tokenScore > 0) {
        matchedTokenCount++
        score += tokenScore
      }
    }

    if (matchedTokenCount === queryTokens.length) {
      score += 120
    }
  }

  return score
}

export function searchToolCatalog(catalog, query, { limit = DEFAULT_SEARCH_LIMIT, namespace } = {}) {
  const list = Array.isArray(catalog) ? catalog : []
  const filtered = list.filter(entry => matchesNamespaceFilter(entry.namespace, namespace))
  const cap = typeof limit === 'number' && Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : DEFAULT_SEARCH_LIMIT

  const trimmedQuery = String(query ?? '').trim()
  const rawQuery = trimmedQuery.toLowerCase()
  if (!rawQuery) {
    const sorted = filtered.slice().sort((a, b) => cmpCodeUnit(a.dotPath, b.dotPath))
    return {
      matches: sorted.slice(0, cap).map(entry => ({
        name: entry.name,
        path: entry.dotPath,
        namespace: entry.namespace,
        description: truncateShort(entry.summary, MAX_SHORT_DESC_CHARS),
      })),
      total: sorted.length,
    }
  }

  const queryTokens = tokenize(trimmedQuery)
  const scored = []
  for (const entry of filtered) {
    const score = scoreCatalogEntry(entry, rawQuery, queryTokens)
    if (score > 0) scored.push({ entry, score })
  }

  scored.sort((a, b) => (b.score - a.score) || cmpCodeUnit(a.entry.dotPath, b.entry.dotPath))
  return {
    matches: scored.slice(0, cap).map(({ entry }) => ({
      name: entry.name,
      path: entry.dotPath,
      namespace: entry.namespace,
      description: truncateShort(entry.summary, MAX_SHORT_DESC_CHARS),
    })),
    total: scored.length,
  }
}

function renderCatalogEntries(entries, options = {}) {
  const tools = entries.map(entry => {
    const meta = CATALOG_TOOL_META.get(entry)
    return {
      name: entry.name,
      description: meta ? meta.description : entry.summary,
      parameters: entry.schema ?? meta?.parameters ?? undefined,
      ...(meta?.outputSchema ? { outputSchema: meta.outputSchema } : {}),
    }
  })

  // Render via sdk-gen using the exact pre-computed catalog paths
  // so collision-renamed bindings (e.g. mcp.a_b.x_2) never collapse back to mcp.a_b.x.
  const explicitBindings = entries.map(entry => {
    const meta = CATALOG_TOOL_META.get(entry)
    return {
      path: Array.isArray(meta?.path) ? meta.path : entry.dotPath.split('.'),
      toolName: entry.name,
      dotPath: entry.dotPath,
    }
  })
  return renderDeltaBindings(tools, explicitBindings, {
    includeFingerprint: options.includeFingerprint !== false,
    compact: Boolean(options.compact),
    maxDescChars: options.maxDescChars,
    maxParamDescChars: options.maxParamDescChars,
  })
}

export function fingerprintToolCatalog(tools, mode = 'script') {
  if (!Array.isArray(tools)) return null
  try {
    const hash = createHash('sha256')
    hash.update(JSON.stringify(String(mode ?? '')))
    hash.update('\n')
    const sorted = tools
      .map(tool => ({ name: toolNameOf(tool), tool }))
      .sort((a, b) => cmpCodeUnit(a.name, b.name))
    for (const { name, tool } of sorted) {
      hash.update(JSON.stringify(name))
      hash.update(':')
      if (tool && typeof tool === 'object') {
        hash.update(typeof tool.description === 'string' ? JSON.stringify(tool.description) : '""')
        hash.update(':')
        hash.update(tool.parameters && typeof tool.parameters === 'object' ? JSON.stringify(tool.parameters) : 'null')
        hash.update(':')
        hash.update(tool.inputSchema && typeof tool.inputSchema === 'object' ? JSON.stringify(tool.inputSchema) : 'null')
        hash.update(':')
        const outSchema = tool.outputSchema ?? tool.output?.schema
        hash.update(outSchema && typeof outSchema === 'object' ? JSON.stringify(outSchema) : 'null')
        hash.update(':')
        hash.update(tool.connector ? '1' : '0')
        hash.update(tool.plugin ? '1' : '0')
        hash.update(typeof tool.source === 'string' ? JSON.stringify(tool.source) : '""')
      } else {
        hash.update('"":null:null:null:00""')
      }
      hash.update('\n')
    }
    return hash.digest('hex')
  } catch {
    return null
  }
}

export function buildToolDocsMap(catalog, options = {}) {
  const list = Array.isArray(catalog) ? catalog : []
  const docs = Object.create(null)
  if (list.length === 0) return docs

  // Single-pass index to preserve exact describeToolCatalog(catalog, entry.name, options)
  // parity across duplicate names, case-only variants, name-vs-dotPath overlaps, and
  // bare-vs-`mcp.`-prefixed dotPath matches.
  const byLowerSelector = new Map()
  const addKey = (key, entry) => {
    if (!key) return
    const existing = byLowerSelector.get(key)
    if (existing === undefined) {
      byLowerSelector.set(key, entry)
    } else if (Array.isArray(existing)) {
      if (existing[existing.length - 1] !== entry) existing.push(entry)
    } else if (existing !== entry) {
      byLowerSelector.set(key, [existing, entry])
    }
  }
  for (const entry of list) {
    if (!entry || typeof entry.name !== 'string') continue
    const nameLower = entry.name.toLowerCase()
    addKey(nameLower, entry)
    if (typeof entry.dotPath === 'string') {
      const dotPathLower = entry.dotPath.toLowerCase()
      if (dotPathLower !== nameLower) {
        addKey(dotPathLower, entry)
      }
      if (dotPathLower.startsWith('mcp.') && dotPathLower.length > 4) {
        const stripped = dotPathLower.slice(4)
        if (!stripped.startsWith('mcp.')) {
          addKey(stripped, entry)
        }
      }
    }
  }

  for (const entry of list) {
    if (!entry || typeof entry.name !== 'string') continue
    const selector = entry.name.trim()
    if (!selector) {
      docs[entry.name] = ''
      continue
    }
    if (selector !== entry.name) {
      docs[entry.name] = describeToolCatalog(list, entry.name, options)
      continue
    }
    const found = byLowerSelector.get(selector.toLowerCase())
    if (Array.isArray(found)) {
      const matched = new Map()
      for (const item of found) matched.set(item.dotPath, item)
      const entries = [...matched.values()].sort((a, b) => cmpCodeUnit(a.dotPath, b.dotPath))
      docs[entry.name] = renderCatalogEntries(entries, options)
    } else {
      docs[entry.name] = renderCatalogEntries([found ?? entry], options)
    }
  }
  return docs
}

export function describeToolCatalog(catalog, namesOrPaths, options = {}) {
  const list = Array.isArray(catalog) ? catalog : []
  const selectors = (Array.isArray(namesOrPaths) ? namesOrPaths : [namesOrPaths])
    .map(item => String(item ?? '').trim())
    .filter(Boolean)

  if (selectors.length === 0) return ''

  const matched = new Map()
  const missing = []

  for (const selector of selectors) {
    const lower = selector.toLowerCase()
    let found = false
    for (const entry of list) {
      if (
        entry.name === selector
        || entry.dotPath === selector
        || entry.name.toLowerCase() === lower
        || entry.dotPath.toLowerCase() === lower
        || (!lower.startsWith('mcp.') && entry.dotPath.toLowerCase() === `mcp.${lower}`)
      ) {
        matched.set(entry.dotPath, entry)
        found = true
      }
    }
    if (!found) {
      for (const entry of list) {
        const nsLower = entry.namespace.toLowerCase()
        if (
          nsLower === lower
          || (!lower.includes('.') && nsLower === `mcp.${lower}`)
          || (lower === 'mcp' && nsLower.startsWith('mcp.'))
        ) {
          matched.set(entry.dotPath, entry)
          found = true
        }
      }
    }
    if (!found) {
      const leafHits = list.filter(entry => leafOfDotPath(entry.dotPath).toLowerCase() === lower)
      if (leafHits.length === 1) {
        matched.set(leafHits[0].dotPath, leafHits[0])
        found = true
      }
    }
    if (!found) missing.push(selector)
  }

  if (matched.size === 0) {
    return `No tools matched: ${missing.join(', ')}.`
  }

  const entries = [...matched.values()].sort((a, b) => cmpCodeUnit(a.dotPath, b.dotPath))
  const rendered = renderCatalogEntries(entries, options)
  if (missing.length === 0) return rendered
  return `${rendered}\nNot found: ${missing.join(', ')}`
}

export function renderNamespaceIndex(tools, { maxSamplesPerNamespace = DEFAULT_SAMPLES_PER_NS } = {}) {
  const catalog = isCatalogArray(tools) ? tools : buildToolCatalog(tools)
  if (catalog.length === 0) return ''

  const sampleCap = typeof maxSamplesPerNamespace === 'number' && Number.isFinite(maxSamplesPerNamespace)
    ? Math.max(0, Math.floor(maxSamplesPerNamespace))
    : DEFAULT_SAMPLES_PER_NS

  const groups = new Map()
  for (const entry of catalog) {
    if (!groups.has(entry.namespace)) groups.set(entry.namespace, [])
    const label = entry.namespace.startsWith('mcp.')
      ? leafOfDotPath(entry.dotPath)
      : entry.dotPath
    groups.get(entry.namespace).push(label)
  }

  const namespaces = [...groups.keys()].sort(cmpCodeUnit)
  const lines = []
  for (const ns of namespaces) {
    const labels = groups.get(ns).slice().sort(cmpCodeUnit)
    const countLabel = labels.length === 1 ? '1 tool' : `${labels.length} tools`
    if (sampleCap === 0) {
      lines.push(`- ${ns} (${countLabel})`)
      continue
    }
    const samples = labels.slice(0, sampleCap)
    const suffix = labels.length > sampleCap ? ', ...' : ''
    lines.push(`- ${ns} (${countLabel}): ${samples.join(', ')}${suffix}`)
  }

  return lines.join('\n')
}
