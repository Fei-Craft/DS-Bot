import {
  SessionCatalogLock,
  buildSoftDirectCallNudge,
  classifyToolTier,
  computeCatalogPrefixHash,
} from '../../src/host/code-mode/catalog-lock.js'
import { renderDeltaBindings, renderScriptSdk, safeIdent, toolFingerprint } from '../../src/host/code-mode/sdk-gen.js'
import { capDisplayOutput, compactStructuredValue } from '../../src/host/code-mode/structured-truncate.js'

const VARIANT_ID = 'layered-v3'
const VARIANT_LABEL = 'Variant D: DS-Bot Layered Concurrent Code Mode v3'

const HEREDOC_RE = /^\/\/\s*@input:\s*([A-Za-z_$][\w$]*)\s*<<['"]?([A-Za-z0-9_-]+)['"]?\s*\n([\s\S]*?)\n\2[ \t]*(?:\n|$)/gm
const CONCURRENCY_RE = /\bPromise\.(?:all|allSettled|race|any)\s*\(/
const STORE_LOAD_RE = /\b(?:store|load)\s*\(/

const SYNTHETIC_TOOL_SEARCH = {
  name: 'tool_search',
  description: 'Search and unlock long-tail MCP, browser, office, document, computer, or mail tools for use inside run_code without changing the cached prompt prefix.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Keyword or namespace (e.g. mcp.github, browser, mail).' },
      unlock: { type: 'boolean', description: 'Unlock matching tool signatures into run_code delta output.' },
      limit: { type: 'integer', description: 'Maximum matches to return.' },
    },
    required: ['query'],
  },
}

const SYNTHETIC_RUN_CODE = {
  name: 'run_code',
  description: 'Execute JavaScript in the code-mode sandbox to batch tool calls concurrently with Promise.all, persist intermediate values via store/load, and emit filtered results.',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'JavaScript source to execute in the sandbox.' },
    },
    required: ['code'],
  },
}

function toolNameOf(tool) {
  return typeof tool === 'string' ? tool : (typeof tool?.name === 'string' ? tool.name : '')
}

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeToolObject(tool) {
  if (typeof tool === 'string') {
    return { name: tool, description: '', parameters: { type: 'object', properties: {} } }
  }
  return tool
}

function dotPathForTool(toolName) {
  if (toolName.startsWith('mcp__')) {
    const rest = toolName.slice(5)
    const sep = rest.indexOf('__')
    if (sep > 0 && sep + 2 < rest.length) {
      return `mcp.${safeIdent(rest.slice(0, sep))}.${safeIdent(rest.slice(sep + 2))}`
    }
    return `mcp.${safeIdent(rest)}`
  }
  return toolName
}

function namespaceForLongTailTool(toolName) {
  if (toolName.startsWith('mcp__')) {
    const rest = toolName.slice(5)
    const sep = rest.indexOf('__')
    const server = sep > 0 ? rest.slice(0, sep) : rest
    return `mcp.${safeIdent(server)}`
  }
  if (toolName.startsWith('cua')) return 'cua'
  const under = toolName.indexOf('_')
  if (under > 0) return toolName.slice(0, under)
  return 'other'
}

function renderLongTailNamespaceIndex(longTailTools) {
  if (longTailTools.length === 0) return ''
  const counts = new Map()
  for (const tool of longTailTools) {
    const ns = namespaceForLongTailTool(toolNameOf(tool))
    counts.set(ns, (counts.get(ns) ?? 0) + 1)
  }
  const summary = [...counts.entries()]
    .sort(([a], [b]) => cmpCodeUnit(a, b))
    .map(([ns, count]) => `${ns}(${count})`)
    .join(', ')
  return `Long-tail namespaces (inspect/unlock via tool_search): ${summary}`
}

function ensureControlMetaTools(controlTools) {
  const names = new Set(controlTools.map(toolNameOf))
  const out = controlTools.slice()
  if (!names.has('tool_search')) out.push(SYNTHETIC_TOOL_SEARCH)
  if (!names.has('run_code')) out.push(SYNTHETIC_RUN_CODE)
  out.sort((a, b) => cmpCodeUnit(toolNameOf(a), toolNameOf(b)))
  return out
}

function buildSystemPrompt({ staticSdkText, longTailIndex }) {
  const parts = [
    'Layered Code Mode (v3): call control-plane tools directly; batch hot-data and unlocked long-tail tools inside run_code.',
    '- Run independent read-only calls concurrently via `await Promise.all([...])`.',
    '- Persist intermediate results across calls with `store(key, value)` / `load(key)`.',
    '- Structured outputs are compacted via a 4-stage head+tail funnel (keeping first and last Promise.all items, URLs, paths, and IDs), with a 32 KiB display cap (24 KiB head + 8 KiB tail).',
  ]
  if (staticSdkText) parts.push(staticSdkText)
  if (longTailIndex) parts.push(longTailIndex)
  return parts.join('\n\n')
}

function parseHeredocInputs(rawCode) {
  const extracted = {}
  const stripped = String(rawCode ?? '').replace(HEREDOC_RE, (_full, name, _tag, body) => {
    extracted[name] = body
    return ''
  })
  return { stripped, extracted }
}

function diffBucket(prevMap, nextMap) {
  const added = []
  const removed = []
  const updated = []
  for (const [name, nextTool] of nextMap.entries()) {
    if (!prevMap.has(name)) {
      added.push(nextTool)
    } else if (toolFingerprint(prevMap.get(name)) !== toolFingerprint(nextTool)) {
      updated.push(nextTool)
    }
  }
  for (const [name, prevTool] of prevMap.entries()) {
    if (!nextMap.has(name)) removed.push(prevTool)
  }
  const byName = (a, b) => cmpCodeUnit(toolNameOf(a), toolNameOf(b))
  added.sort(byName)
  removed.sort(byName)
  updated.sort(byName)
  return { added, removed, updated }
}

export function createLayeredCodeModeVariant() {
  const catalogLock = new SessionCatalogLock()
  const lockedLongTailIndex = new Map()

  function computeSurface(tools) {
    const normalized = (Array.isArray(tools) ? tools : []).map(normalizeToolObject)
    const controlTools = []
    const hotDataTools = []
    const longTailTools = []

    for (const tool of normalized) {
      const tier = classifyToolTier(tool)
      if (tier === 'control') controlTools.push(tool)
      else if (tier === 'hot-data') hotDataTools.push(tool)
      else longTailTools.push(tool)
    }

    const schemas = ensureControlMetaTools(controlTools)
    const topLevelNames = schemas.map(toolNameOf).sort(cmpCodeUnit)
    const hotSdkRaw = renderScriptSdk(hotDataTools, { mode: 'script', includeGuidance: false })
    const longTailIndex = renderLongTailNamespaceIndex(longTailTools)
    const staticSdkText = hotSdkRaw
    const prefixHash = computeCatalogPrefixHash({
      mode: VARIANT_ID,
      topLevelNames,
      staticSdkText,
    })

    return {
      schemas,
      topLevelNames,
      hotDataTools,
      longTailTools,
      staticSdkText,
      longTailIndex,
      prefixHash,
    }
  }

  return {
    id: VARIANT_ID,
    label: VARIANT_LABEL,

    buildPromptAndSchemas(tools, opts = {}) {
      const sessionId = opts.sessionId ? String(opts.sessionId) : null
      if (sessionId && opts.boundaryReason) {
        catalogLock.invalidateOnBoundary(sessionId, opts.boundaryReason)
        lockedLongTailIndex.delete(sessionId)
      }

      const fresh = computeSurface(tools)
      const schemaByName = new Map(fresh.schemas.map(tool => [toolNameOf(tool), tool]))

      let locked = {
        mode: VARIANT_ID,
        topLevelNames: fresh.topLevelNames,
        staticSdkText: fresh.staticSdkText,
        prefixHash: fresh.prefixHash,
      }
      let effectiveLongTailIndex = fresh.longTailIndex
      let unlockedTools = []

      if (sessionId) {
        locked = catalogLock.lockOrGet(sessionId, () => {
          lockedLongTailIndex.set(sessionId, fresh.longTailIndex)
          return {
            mode: VARIANT_ID,
            topLevelNames: fresh.topLevelNames,
            staticSdkText: fresh.staticSdkText,
            prefixHash: fresh.prefixHash,
          }
        })
        effectiveLongTailIndex = lockedLongTailIndex.get(sessionId) ?? fresh.longTailIndex
        if (Array.isArray(opts.unlockLongTail) && opts.unlockLongTail.length > 0) {
          catalogLock.unlockTools(sessionId, opts.unlockLongTail)
        }
        unlockedTools = catalogLock.unlockedTools(sessionId)
      }

      const schemas = locked.topLevelNames
        .map(name => schemaByName.get(name) ?? (name === 'tool_search' ? SYNTHETIC_TOOL_SEARCH : name === 'run_code' ? SYNTHETIC_RUN_CODE : { name, description: '', parameters: { type: 'object', properties: {} } }))
      const systemPrompt = buildSystemPrompt({
        staticSdkText: locked.staticSdkText,
        longTailIndex: effectiveLongTailIndex,
      })

      return {
        mode: locked.mode,
        systemPrompt,
        schemas,
        topLevelNames: [...locked.topLevelNames],
        staticSdkText: locked.staticSdkText,
        longTailIndex: effectiveLongTailIndex,
        hotTools: fresh.hotDataTools.map(toolNameOf).sort(cmpCodeUnit),
        longTailTools: fresh.longTailTools.map(toolNameOf).sort(cmpCodeUnit),
        unlockedTools,
        prefixHash: locked.prefixHash,
        compactOutput: (value, maxBytes, compactOpts) => compactStructuredValue(value, maxBytes, compactOpts),
        capDisplay: (text, displayOpts) => capDisplayOutput(text, displayOpts),
      }
    },

    prepareCode(rawCode, inputs = {}) {
      const { stripped, extracted } = parseHeredocInputs(rawCode)
      const mergedInputs = { ...extracted, ...(inputs && typeof inputs === 'object' ? inputs : {}) }
      const code = stripped.trim()
      return {
        code,
        inputs: mergedInputs,
        usesConcurrency: CONCURRENCY_RE.test(code),
        usesStoreLoad: STORE_LOAD_RE.test(code),
      }
    },

    onToolCatalogChange(prevTools, nextTools) {
      const bucketize = list => {
        const control = new Map()
        const hotData = new Map()
        const longTail = new Map()
        for (const raw of (Array.isArray(list) ? list : [])) {
          const tool = normalizeToolObject(raw)
          const name = toolNameOf(tool)
          if (!name) continue
          const tier = classifyToolTier(tool)
          if (tier === 'control') control.set(name, tool)
          else if (tier === 'hot-data') hotData.set(name, tool)
          else longTail.set(name, tool)
        }
        return { control, hotData, longTail }
      }

      const prev = bucketize(prevTools)
      const next = bucketize(nextTools)
      const controlDiff = diffBucket(prev.control, next.control)
      const hotDataDiff = diffBucket(prev.hotData, next.hotData)
      const longTailDiff = diffBucket(prev.longTail, next.longTail)

      const controlOrHotChanged =
        controlDiff.added.length > 0 || controlDiff.removed.length > 0 || controlDiff.updated.length > 0 ||
        hotDataDiff.added.length > 0 || hotDataDiff.removed.length > 0 || hotDataDiff.updated.length > 0
      const longTailChanged =
        longTailDiff.added.length > 0 || longTailDiff.removed.length > 0 || longTailDiff.updated.length > 0

      const deltaTargets = [...longTailDiff.added, ...longTailDiff.updated]
      const deltaText = deltaTargets.length > 0 ? renderDeltaBindings(deltaTargets, 'script') : ''

      return {
        prefixStable: true,
        prefixInvalidated: false,
        deferredUntilBoundary: controlOrHotChanged,
        delivery: longTailChanged ? 'tool-result-delta' : 'none',
        reason: controlOrHotChanged ? 'control-or-hot-data-changed' : (longTailChanged ? 'long-tail-delta' : 'unchanged'),
        addedControl: controlDiff.added.map(toolNameOf),
        removedControl: controlDiff.removed.map(toolNameOf),
        updatedControl: controlDiff.updated.map(toolNameOf),
        addedHotData: hotDataDiff.added.map(toolNameOf),
        removedHotData: hotDataDiff.removed.map(toolNameOf),
        updatedHotData: hotDataDiff.updated.map(toolNameOf),
        addedLongTail: longTailDiff.added.map(toolNameOf),
        removedLongTail: longTailDiff.removed.map(toolNameOf),
        updatedLongTail: longTailDiff.updated.map(toolNameOf),
        deltaText,
      }
    },

    describeDirectCall(toolName) {
      const name = toolNameOf(toolName)
      const tier = classifyToolTier(name)
      if (tier === 'control') {
        return {
          tier,
          allowed: true,
          softFallback: false,
          dotPath: null,
          nudge: null,
        }
      }
      const dotPath = dotPathForTool(name)
      return {
        tier,
        allowed: true,
        softFallback: true,
        dotPath,
        nudge: buildSoftDirectCallNudge(name, dotPath),
      }
    },
  }
}
