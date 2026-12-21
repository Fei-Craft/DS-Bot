// Baseline Variant A adapters: Current DS-Bot Code Mode v2 (hybrid & script modes)
// plus Native (code-mode off) baseline for apples-to-apples comparison.
import { createHash } from 'node:crypto'
import { parseScriptCall } from '../../src/host/code-mode/parser.js'
import { preflightScript } from '../../src/host/code-mode/preflight.js'
import {
  TOP_LEVEL_ONLY_TOOLS,
  buildBindings,
  isDirectTool,
  renderScriptSdk,
} from '../../src/host/code-mode/sdk-gen.js'

const RUN_CODE_SCHEMA = {
  name: 'run_code',
  description: 'Execute JavaScript with top-level await in an isolated sandbox to orchestrate multiple tool calls, loops, branches, and parallel reads in one turn.',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'JavaScript program with top-level await.' },
      inputs: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional raw string inputs.' },
      description: { type: 'string', description: 'Optional short summary.' },
    },
    required: ['code'],
  },
}

const WAIT_FOR_SCRIPT_SCHEMA = {
  name: 'wait_for_script',
  description: 'Observe, check status of, or stop a running run_code script by its toolCallId.',
  parameters: {
    type: 'object',
    properties: {
      toolCallId: { type: 'string' },
      action: { type: 'string', enum: ['wait', 'status', 'kill'] },
    },
    required: ['toolCallId'],
  },
}

function hashPrefix(schemas, sdkText) {
  return createHash('sha256')
    .update(JSON.stringify(schemas))
    .update('\0')
    .update(sdkText)
    .digest('hex')
    .slice(0, 16)
}

export function createNativeBaseline() {
  return {
    id: 'native',
    label: 'Baseline 0: Native Tools (Code Mode Off)',
    capabilities: {
      storeLoad: false,
      structuredTruncate: false,
      lazyDiscovery: false,
      prefixLock: false,
      tsStrip: false,
      flatMcpAlias: false,
    },
    buildPromptAndSchemas(tools) {
      const schemas = tools.map(t => ({ name: t.name, description: t.description, parameters: t.parameters }))
      const sdkText = ''
      return {
        schemas,
        sdkText,
        prefixHash: hashPrefix(schemas, sdkText),
      }
    },
    prepareCode() {
      return { ok: false, reason: 'Code mode disabled' }
    },
    onToolCatalogChange(prevTools, nextTools) {
      const before = this.buildPromptAndSchemas(prevTools)
      const after = this.buildPromptAndSchemas(nextTools)
      return { prefixStable: before.prefixHash === after.prefixHash, before, after }
    },
    describeDirectCall(toolName) {
      return { allowed: true, topLevel: true, softFallback: false, toolName }
    },
  }
}

export function createV2BaselineVariant(mode = 'hybrid') {
  return {
    id: `v2-${mode}`,
    label: mode === 'hybrid'
      ? 'Variant A1: Current DS-Bot v2 (hybrid)'
      : 'Variant A2: Current DS-Bot v2 (script)',
    capabilities: {
      storeLoad: false,
      structuredTruncate: false,
      lazyDiscovery: false,
      prefixLock: false,
      tsStrip: false,
      flatMcpAlias: false,
    },
    buildPromptAndSchemas(tools) {
      const direct = tools.filter(t => isDirectTool(t, mode, { foldMcpInHybrid: true }))
      const schemas = [
        ...direct.map(t => ({ name: t.name, description: t.description, parameters: t.parameters })),
        RUN_CODE_SCHEMA,
        WAIT_FOR_SCRIPT_SCHEMA,
      ]
      const sdkText = renderScriptSdk(tools, { mode, includeGuidance: true, foldMcpInHybrid: true })
      return {
        schemas,
        sdkText,
        prefixHash: hashPrefix(schemas, sdkText),
      }
    },
    prepareCode(rawCode, explicitInputs, tools) {
      try {
        const parsed = parseScriptCall(rawCode, explicitInputs)
        const bindings = buildBindings(tools, mode)
        const schemaByName = new Map(tools.map(t => [t.name, t]))
        const check = preflightScript({
          code: parsed.code,
          bindings,
          toolSchemas: schemaByName,
          topLevelTools: TOP_LEVEL_ONLY_TOOLS,
        })
        if (!check.ok) return { ok: false, reason: check.message }
        return { ok: true, code: parsed.code, inputs: parsed.inputs }
      } catch (err) {
        return { ok: false, reason: err.message }
      }
    },
    onToolCatalogChange(prevTools, nextTools) {
      const before = this.buildPromptAndSchemas(prevTools)
      const after = this.buildPromptAndSchemas(nextTools)
      return { prefixStable: before.prefixHash === after.prefixHash, before, after }
    },
    describeDirectCall(toolName) {
      const topLevel = isDirectTool(toolName, mode, { foldMcpInHybrid: true })
      if (topLevel) return { allowed: true, topLevel: true, softFallback: false }
      if (mode === 'script') return { allowed: true, topLevel: false, softFallback: true, nudge: true }
      return { allowed: false, topLevel: false, softFallback: false }
    },
  }
}
