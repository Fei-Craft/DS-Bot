import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline'

import { parseScriptCall, ScriptCallError } from './code-mode/parser.js'
import { stripTypeScriptSyntax } from './code-mode/ts-strip.js'
import { ScriptSessionStore } from './code-mode/session-store.js'
import {
  buildAllToolsList,
  buildToolCatalog,
  describeToolCatalog,
  searchToolCatalog,
} from './code-mode/discovery.js'
import {
  CONTROL_PLANE_TOOLS,
  HOT_DATA_PLANE_TOOLS,
  SessionCatalogLock,
  buildSoftDirectCallNudge,
  classifyToolTier,
} from './code-mode/catalog-lock.js'
import {
  TOP_LEVEL_ONLY_TOOLS,
  buildBindings,
  dotPathForToolName,
  isDirectTool,
  isProgramTool,
  renderDeltaBindings,
  renderScriptSdk,
} from './code-mode/sdk-gen.js'
import { preflightScript } from './code-mode/preflight.js'
import { dryRunScript } from './code-mode/dry-run.js'
import { ScriptWorkerPool } from './code-mode/sandbox-host.js'
import { DEFAULT_CPU_MS, DEFAULT_HEAP_BYTES, DEFAULT_STACK_BYTES } from './code-mode/protocol.js'
import { NestedToolDispatcher, MAX_CONCURRENT_DISPATCH } from './code-mode/dispatcher.js'
import {
  DEFAULT_SHARED_TEXT_BUDGET,
  DEFAULT_TOOL_ECHO_BUDGET,
  ScriptOutputLedger,
} from './code-mode/output.js'
import { DEFAULT_FOREGROUND_WAIT_MS, ScriptRunManager } from './code-mode/manager.js'

export const name = 'ds-bot-code-mode'
export const inject = ['tools', 'systemPrompt']
export const VALID_CODE_MODES = new Set(['off', 'layered', 'hybrid', 'script', 'code-only'])

// Tracks the chain of active `run_code` execution hooks along the current async call
// stack (including nested subagent runs spawned inside a `run_code` call) so approval
// waits pause only the initiating run(s), never unrelated scripts in the same session.
const activeRunApprovalScope = new AsyncLocalStorage()

export const Config = z.object({
  mode: z.union([z.const('layered'), z.const('hybrid'), z.const('script'), z.const('code-only')]).default('layered'),
  maxResultChars: z.natural().min(256),
  sharedTextBudget: z.natural().min(256).default(DEFAULT_SHARED_TEXT_BUDGET),
  toolEchoBudget: z.natural().min(256).default(DEFAULT_TOOL_ECHO_BUDGET),
  foregroundWaitMs: z.natural().min(1000).default(DEFAULT_FOREGROUND_WAIT_MS),
  foldMcpInHybrid: z.boolean().default(true),
  dryRunPreflight: z.boolean().default(true),
  dryRunTimeoutMs: z.natural().min(50).default(500),
  strictScriptDirectCalls: z.boolean().default(false),
  lockPrefixInLayered: z.boolean().default(true),
  heapBytes: z.natural().min(8 * 1024 * 1024).default(DEFAULT_HEAP_BYTES),
  cpuMs: z.natural().min(50).default(DEFAULT_CPU_MS),
  maxConcurrentTools: z.natural().min(1).default(MAX_CONCURRENT_DISPATCH),
})

export {
  isProgramTool,
  isDirectTool,
  renderScriptSdk,
  renderDeltaBindings,
  parseScriptCall,
  ScriptCallError,
}

// Keep a compatibility export for tests/callers inspecting truncation directly.
export function capResultText(text, maxChars) {
  const chars = Array.from(String(text ?? ''))
  const budget = Math.max(0, Math.floor(maxChars))
  if (chars.length <= budget) return String(text ?? '')
  let omitted = chars.length
  let marker
  let kept
  let previous
  do {
    previous = omitted
    marker = `\n[code-mode: ${omitted} characters omitted. Filter in code and return only what is needed instead of raw dumps.]\n`
    kept = Math.max(0, budget - marker.length)
    omitted = chars.length - kept
  } while (omitted !== previous)
  if (kept === 0) return Array.from(marker).slice(0, budget).join('')
  const head = Math.ceil(kept * 0.7)
  const tail = kept - head
  return chars.slice(0, head).join('') + marker + (tail > 0 ? chars.slice(-tail).join('') : '')
}

export function renderCompactSdk(tools, mode = 'hybrid') {
  return renderScriptSdk(tools, { mode, includeGuidance: true })
}

const RUN_CODE_DESCRIPTION = [
  'Execute JavaScript/TypeScript with top-level `await` in an isolated sandbox to orchestrate multiple tool calls, loops, branches, and parallel reads in one turn.',
  'Only values passed to `text()`, `console.*`, `image()`, `notify()`, or returned from the script reach you; intermediate tool outputs stay inside the script.',
  'Use `store(key, value, desc?)` / `load(key)` / `storeKeys()` for cross-turn state, and `ALL_TOOLS` / `searchTools(q)` / `describeTool(name)` for in-script tool introspection.',
  'Pass multiline file bodies, patches, or scripts via the `inputs` object or leading/interleaved `// @input: name <<\'TAG\'` blocks and read them as `inputs.<name>`.',
  'Prefix `// @script: {"startInBackground": true}` to launch a long job immediately and inspect or stop it later with `wait_for_script`.',
].join(' ')

const WAIT_FOR_SCRIPT_DESCRIPTION = 'Observe, check status of, or stop a running `run_code` script by its `toolCallId` (supports unambiguous ID prefixes). Use `action: "wait"` (default) to wait for completion or progress, `"status"` for an immediate snapshot, or `"kill"` to cancel the script and its active calls.'

const TOOL_SEARCH_DESCRIPTION = 'Search and inspect the tools that are only listed by name (Bot, group, capability, connector and schedule management, MCP servers, browser, office, computer) for use inside `run_code`. Returns exact TypeScript signatures ready to call via `tools.mcp.<server>.<tool>(args)` or `tools["mcp__<server>__<tool>"](args)`.'

function formatFailureMessage(err, statementAt) {
  let message = err?.message || String(err ?? 'Script execution failed')
  if (err?.position?.line !== undefined && typeof statementAt === 'function') {
    const stmt = statementAt(err.position.line)
    if (stmt) {
      const [first, ...rest] = message.split('\n')
      message = [first, `  at: ${stmt}`, ...rest].join('\n')
    }
  }
  if (err?.settled && !err.toolUseId) {
    message += `\n  after ${err.settled.label} (call #${err.settled.ordinal}) settled`
  }
  return message
}

function shapeDispatchLog(ctx, payload) {
  if (typeof ctx.waterfall !== 'function') return Promise.resolve(payload.content)
  try {
    return Promise.resolve(ctx.waterfall('tools/ptc-dispatch-log', payload, () => payload.content))
      .catch(() => payload.content)
  } catch {
    return Promise.resolve(payload.content)
  }
}

function filterVisibleTools(executor, tools) {
  const filtered = typeof executor?.filterTools === 'function' ? executor.filterTools(tools) : tools
  return typeof executor?.filterConnectorTools === 'function' ? executor.filterConnectorTools(filtered) : filtered
}

function createProgramToolSet(ctx, input, { mode, filterTools }) {
  const tools = ctx.tools
  return {
    dispose() {},
    view(scope) {
      if (scope !== input.agent) return new Map()
      let admitted = input.toolSet?.view(scope)
      if (admitted === undefined) {
        // DSH 0.2.2 fallback when `input.toolSet` is omitted. DSH 0.2.3 replaces
        // `definitions`/`executable`/`toolSet` with composable roots and `toolStep`,
        // where `tools.getAll(scope)` returns only the selected root's model-facing
        // entries (e.g. `run_code`), not program bindings. Fail closed rather than
        // approximating bindings from `getAll()` until code-mode migrates to 0.2.3 roots.
        if (typeof tools?.definitions !== 'function' || typeof tools?.executable !== 'function') {
          return new Map()
        }
        admitted = new Map(
          tools.definitions(scope)
            .filter(tool => tools.executable(tool.name, scope) === tool)
            .map(tool => [tool.name, tool]),
        )
      }
      let entries = [...admitted].filter(([toolName]) => toolName !== 'run_code' && toolName !== 'wait_for_script' && toolName !== 'tool_search')
      if (mode === 'layered' || mode === 'hybrid' || mode === 'script') {
        entries = entries.filter(([, tool]) => isProgramTool(tool, mode))
      }
      if (typeof filterTools === 'function') {
        const allowed = new Set(filterTools(entries.map(([, tool]) => tool)).map(tool => tool.name))
        entries = entries.filter(([toolName]) => allowed.has(toolName))
      }
      return new Map(entries)
    },
  }
}

function capResultContent(result, maxChars) {
  if (!result || !Array.isArray(result.content)) return result
  const textBlocks = result.content.filter(block => block?.type === 'text')
  if (textBlocks.length === 0) return result
  const joined = textBlocks.map(block => String(block.text ?? '')).join('\n')
  if (Array.from(joined).length <= maxChars) return result
  const nonText = result.content.filter(block => block?.type !== 'text')
  // Preserve valid compacted JSON in leading block(s) by trimming trailing closingLine first.
  if (textBlocks.length >= 2) {
    const bodyText = textBlocks.slice(0, -1).map(block => String(block.text ?? '')).join('\n')
    const trimmedBody = bodyText.trim()
    const isValidJsonBody = (trimmedBody.startsWith('{') || trimmedBody.startsWith('[')) && (() => {
      try { JSON.parse(trimmedBody); return true } catch { return false }
    })()
    const bodyLen = Array.from(bodyText).length
    if (isValidJsonBody && bodyLen <= maxChars) {
      const remaining = maxChars - bodyLen - 1
      if (remaining >= 24) {
        const closing = String(textBlocks.at(-1).text ?? '')
        const trimmedClosing = Array.from(closing).slice(0, remaining - 1).join('') + ']'
        return {
          ...result,
          content: [{ type: 'text', text: `${bodyText}\n${trimmedClosing}` }, ...nonText],
        }
      }
      return {
        ...result,
        content: [{ type: 'text', text: bodyText }, ...nonText],
      }
    }
  }
  return {
    ...result,
    content: [{ type: 'text', text: capResultText(joined, maxChars) }, ...nonText],
  }
}

export class CodeModeExecutor {
  constructor(ctx, config = {}, options = {}) {
    this.ctx = ctx
    const parsed = Config(config)
    // Legacy `maxResultChars` caps outer output; reserve headroom for closingLine so
    // structured compacted JSON + closingLine stay inside outerCap without mid-JSON slicing.
    const headroom = parsed.maxResultChars !== undefined
      ? (parsed.maxResultChars >= 1024 ? 512 : parsed.maxResultChars >= 384 ? Math.min(256, Math.floor(parsed.maxResultChars * 0.5)) : 0)
      : 0
    this.config = {
      ...parsed,
      sharedTextBudget: parsed.maxResultChars !== undefined
        ? Math.max(128, parsed.maxResultChars - headroom)
        : parsed.sharedTextBudget,
    }
    this.filterTools = typeof options.filterTools === 'function' ? options.filterTools : undefined
    this.filterConnectorTools = typeof options.filterConnectorTools === 'function' ? options.filterConnectorTools : undefined
    this.redactSecrets = typeof options.redactSecrets === 'function' ? options.redactSecrets : (s => s)
    this.getUnloadedPacks = typeof options.getUnloadedPacks === 'function' ? options.getUnloadedPacks : (() => [])
    this.canYieldOnSteer = typeof options.canYieldOnSteer === 'function' ? options.canYieldOnSteer : undefined
    this.logDir = options.logDir ?? join(tmpdir(), 'ds-bot-script-logs')
    this.native = new NativeToolExecutor(ctx)
    this.workerPool = options.workerPool ?? new ScriptWorkerPool({ idleTtlMs: 30_000 })
    this.ownsWorkerPool = options.workerPool === undefined
    this.manager = options.manager ?? new ScriptRunManager({
      foregroundWaitMs: this.config.foregroundWaitMs,
      onBackgroundComplete: options.onBackgroundComplete,
      onNotify: options.onNotify,
    })
    this.ownsManager = options.manager === undefined
    this._injectedSessionStore = options.sessionStore ?? null
    this._sessionStores = new Map()
    this.ownsSessionStore = options.sessionStore === undefined
    this.catalogLock = new SessionCatalogLock()
    this._lockedPolicyFingerprint = null
    this.policyFingerprintOf = typeof options.policyFingerprint === 'function' ? options.policyFingerprint : null
    this.liveApprovalHooks = new Set()
    this.activeApprovalHooks = new Map()
    this.activeCallApprovalHooks = new Map()
    this.activeSignalApprovalHooks = new Map()
    this.activeLocalApprovalWaits = new Map()
    this._disposed = false

    this.nonEnumerableToolSurface = true
    this.runCodeTool = this.#createRunCodeTool()
    this.waitForScriptTool = this.#createWaitForScriptTool()
    this.toolSearchTool = this.#createToolSearchTool()

    this.pipeline = new ToolExecutionPipeline(ctx, {
      get: (toolName, scope, toolSet) => {
        if (toolName === 'run_code') return this.runCodeTool
        if (toolName === 'wait_for_script') return this.waitForScriptTool
        if (toolName === 'tool_search') return this.toolSearchTool
        return ctx.tools.executable(toolName, scope, toolSet)
      },
      reject: (toolName, nested) => {
        if (nested) {
          if (toolName === 'run_code' || toolName === 'wait_for_script' || toolName === 'tool_search') {
            return {
              code: 'CODE_MODE_RECURSION',
              message: toolName === 'tool_search'
                ? 'tool_search is a top-level tool; inside a script use searchTools(query), describeTool(name), or ALL_TOOLS directly.'
                : `${toolName} cannot be called inside a running script.`,
            }
          }
          return undefined
        }
        if (toolName === 'run_code' || toolName === 'wait_for_script') return undefined
        if (toolName === 'tool_search') {
          if (this.config.mode === 'layered') return undefined
          return {
            code: 'UNKNOWN_TOOL',
            message: `Tool "tool_search" is only available in layered mode. In ${this.config.mode} mode, use searchTools(query), describeTool(name), or ALL_TOOLS inside run_code.`,
          }
        }
        if (this.config.mode === 'code-only') {
          return {
            code: 'UNKNOWN_TOOL',
            message: `Tool "${toolName}" is not directly callable in code-only mode. Call it inside run_code via tools.${toolName}(args).`,
          }
        }
        if ((this.config.mode === 'script' || this.config.mode === 'layered') && this.config.strictScriptDirectCalls) {
          const topSet = this.config.mode === 'layered' ? CONTROL_PLANE_TOOLS : TOP_LEVEL_ONLY_TOOLS
          if (!topSet.has(toolName)) {
            return {
              code: 'UNKNOWN_TOOL',
              message: `Tool "${toolName}" is bound inside run_code in ${this.config.mode} mode. Call it via tools.${toolName}(args) inside run_code.`,
            }
          }
        }
        return undefined
      },
    })

    // Keep executor tool names known to systemPrompt tool-order sorting without leaking schemas to unselected scopes.
    if (typeof ctx.systemPrompt?.tools === 'function') {
      this._disposeToolOrder = ctx.systemPrompt.tools(({ scope }) => {
        if (ctx.tools.selectExecutor(scope) !== this) return { schemas: [], knownNames: [] }
        const knownNames = this.config.mode === 'layered'
          ? ['run_code', 'wait_for_script', 'tool_search']
          : ['run_code', 'wait_for_script']
        return { schemas: [], knownNames }
      })
    }

    // Pause active script foreground wait timers while a nested call waits on user approval
    // (both DSH `approval/request` waterfall waits and DS Bot's direct-local approval waits).
    if (typeof ctx.on === 'function') {
      this._disposeApproval = ctx.on('approval/request', async (request, next) => {
        const scoped = this.#resolveScopedApprovalHooks({
          callId: request?.callId,
          signal: request?.signal,
        })
        if (scoped.size === 0) return next()
        const paused = []
        try {
          for (const hook of scoped) {
            hook.pause()
            paused.push(hook)
          }
          return await next()
        } finally {
          for (const hook of paused) {
            try { hook.resume() } catch {}
          }
        }
      }, { prepend: true })
      this._disposeLocalApproval = ctx.on('ds-bot/local-approval-wait', (event) => {
        if (!event || typeof event !== 'object') return
        const { id, action, callId, signal } = event
        if (typeof id !== 'string' || id === '') return
        if (action === 'pause') {
          if (this.activeLocalApprovalWaits.has(id)) return
          const matched = this.#resolveScopedApprovalHooks({ callId, signal })
          if (matched.size === 0) return
          const paused = new Set()
          try {
            for (const hook of matched) {
              hook.pause()
              paused.add(hook)
            }
          } catch (error) {
            for (const hook of paused) {
              try { hook.resume() } catch {}
            }
            throw error
          }
          if (paused.size > 0) this.activeLocalApprovalWaits.set(id, paused)
          return
        }
        if (action === 'resume') {
          const paused = this.activeLocalApprovalWaits.get(id)
          if (!paused) return
          this.activeLocalApprovalWaits.delete(id)
          for (const hook of paused) {
            try { hook.resume() } catch {}
          }
        }
      })
    }

    this.sections = [{
      name: 'tools:code-mode',
      order: typeof ctx.systemPrompt?.getSectionOrder === 'function'
        ? ctx.systemPrompt.getSectionOrder('TOOLS_SDK')
        : 5000,
      interpolate: false,
      text: tools => {
        const visible = filterVisibleTools(this, tools)
        if (this.config.mode === 'layered' && this.config.lockPrefixInLayered && visible.length > 0) {
          const policyFp = this.#computeSectionPolicyFingerprint(visible)
          if (this._lockedPolicyFingerprint !== null && this._lockedPolicyFingerprint !== policyFp) {
            this.catalogLock.invalidateOnBoundary('section', 'policy')
          }
          const locked = this.catalogLock.lockOrGet('section', () => {
            const staticSdkText = renderScriptSdk(visible, {
              mode: this.config.mode,
              includeGuidance: true,
              foldMcpInHybrid: this.config.foldMcpInHybrid,
            })
            const topLevelNames = visible
              .filter(tool => isDirectTool(tool, this.config.mode, { foldMcpInHybrid: this.config.foldMcpInHybrid }))
              .map(tool => (typeof tool === 'string' ? tool : tool?.name))
              .filter(Boolean)
            return { mode: this.config.mode, topLevelNames, staticSdkText }
          })
          this._lockedPolicyFingerprint = policyFp
          return locked.staticSdkText
        }
        return renderScriptSdk(visible, {
          mode: this.config.mode,
          includeGuidance: true,
          foldMcpInHybrid: this.config.foldMcpInHybrid,
        })
      },
    }]
  }

  #computeSectionPolicyFingerprint(visibleTools) {
    // Key prefix lock strictly on Tier-1 (control) + Tier-2 (hot-data) membership from classifyToolTier
    // plus caller policy (hidden/connector revocations), so late-arriving Tier-3 long-tail tools
    // (whether prefixed like mcp__* or non-prefixed like read_browser / custom plugin tools) never bust prefix cache.
    const tier12 = visibleTools
      .filter(tool => {
        const name = typeof tool === 'string' ? tool : tool?.name
        return typeof name === 'string' && (CONTROL_PLANE_TOOLS.has(name) || HOT_DATA_PLANE_TOOLS.has(name) || classifyToolTier(tool) !== 'long-tail')
      })
      .map(tool => (typeof tool === 'string' ? tool : tool?.name))
      .sort()
    const extraPolicy = this.policyFingerprintOf ? String(this.policyFingerprintOf() ?? '') : ''
    return `${tier12.join(',')}|${extraPolicy}`
  }

  invalidatePrefixLock(sessionId = 'section', reason = 'boundary') {
    this._lockedPolicyFingerprint = null
    this.catalogLock.invalidateOnBoundary('section', reason)
    if (sessionId && sessionId !== 'section') {
      this.catalogLock.invalidateOnBoundary(sessionId, reason)
    }
  }

  #bindSignalHooks(signal, entries) {
    if (!signal || !Array.isArray(entries) || entries.length === 0) return () => {}
    const token = [...entries]
    let set = this.activeSignalApprovalHooks.get(signal)
    if (set === undefined) this.activeSignalApprovalHooks.set(signal, set = new Set())
    set.add(token)
    return () => {
      set.delete(token)
      if (set.size === 0) this.activeSignalApprovalHooks.delete(signal)
    }
  }

  #resolveScopedApprovalHooks({ callId, signal } = {}) {
    const matched = new Set()
    const addEntries = (entries) => {
      if (!entries) return
      for (const entry of entries) {
        if (entry?.executor === this && this.liveApprovalHooks.has(entry.hook)) {
          matched.add(entry.hook)
        }
      }
    }
    addEntries(activeRunApprovalScope.getStore())
    if (typeof callId === 'string' && callId !== '') {
      addEntries(this.activeCallApprovalHooks.get(callId))
    }
    if (signal !== undefined && signal !== null) {
      const tokens = this.activeSignalApprovalHooks.get(signal)
      if (tokens) {
        for (const token of tokens) addEntries(token)
      }
    }
    return matched
  }

  #releaseHookWaits(hook) {
    for (const [waitId, paused] of this.activeLocalApprovalWaits) {
      if (!paused.delete(hook)) continue
      try { hook.resume() } catch {}
      if (paused.size === 0) this.activeLocalApprovalWaits.delete(waitId)
    }
  }

  #runCodeSchema() {
    return {
      name: 'run_code',
      description: RUN_CODE_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: 'JavaScript program with top-level await. Optional leading `// @script: {"startInBackground": true}` and leading/interleaved `// @input: name <<\'TAG\'` blocks are supported.',
          },
          inputs: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional named raw strings exposed as read-only `inputs.<name>` inside `code` to avoid JS string escaping for multiline patches, file bodies, or commands.',
          },
          description: {
            type: 'string',
            description: 'Optional short one-line summary of what this script does.',
          },
        },
        required: ['code'],
        additionalProperties: false,
      },
    }
  }

  programToolSet(input, { hybrid = true, mode } = {}) {
    return createProgramToolSet(this.ctx, input, {
      mode: mode ?? (hybrid ? 'hybrid' : 'code-only'),
      filterTools: tools => filterVisibleTools(this, tools),
    })
  }

  #waitForScriptSchema() {
    return {
      name: 'wait_for_script',
      description: WAIT_FOR_SCRIPT_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          toolCallId: {
            type: 'string',
            description: 'The toolCallId of the running run_code call (exact ID or unambiguous prefix).',
          },
          action: {
            type: 'string',
            enum: ['wait', 'status', 'kill'],
            description: '"wait" (default) waits up to the foreground window, "status" returns immediately, "kill" stops the script and its active calls.',
          },
        },
        required: ['toolCallId'],
        additionalProperties: false,
      },
    }
  }

  #toolSearchSchema() {
    return {
      name: 'tool_search',
      description: TOOL_SEARCH_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Keyword, tool name, or namespace (e.g. "mcp.github", "browser", "issue", "sql").',
          },
          namespace: {
            type: 'string',
            description: 'Optional namespace filter such as "mcp.github", "browser", or "office".',
          },
          unlock: {
            type: 'boolean',
            description: 'When true (default), include full TypeScript signatures for matched tools so you can call them immediately inside run_code.',
          },
          limit: {
            type: 'integer',
            description: 'Maximum number of matching tools to return (default 10, max 25).',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
    }
  }

  #storeFor(sessionId = 'default') {
    if (this._injectedSessionStore) return this._injectedSessionStore
    const key = String(sessionId ?? 'default')
    let store = this._sessionStores.get(key)
    if (store === undefined) {
      // If a single-session standalone caller pre-populated `executor.sessionStore`
      // ('default') before the first named session executes, adopt it for that first session
      // while keeping any subsequent distinct sessionId strictly isolated.
      if (key !== 'default' && this._sessionStores.size === 1 && this._sessionStores.has('default')) {
        store = this._sessionStores.get('default')
        this._sessionStores.delete('default')
        this._sessionStores.set(key, store)
        return store
      }
      store = new ScriptSessionStore({ redact: this.redactSecrets })
      this._sessionStores.set(key, store)
    }
    return store
  }

  get sessionStore() {
    if (this._injectedSessionStore) return this._injectedSessionStore
    if (this._sessionStores.size === 1) return this._sessionStores.values().next().value
    return this.#storeFor('default')
  }

  #buildToolDocsMap(catalog) {
    // Emit each tool's TS doc ONCE keyed by canonical tool name; sandbox-worker resolves
    // dotPath, namespace, and "mcp" selectors lazily from ALL_TOOLS + toolDocs.
    const docs = Object.create(null)
    for (const entry of catalog) {
      docs[entry.name] = describeToolCatalog(catalog, entry.name)
    }
    return docs
  }

  #buildStoreSnapshot(sessionId) {
    const store = this.#storeFor(sessionId)
    const snapshot = Object.create(null)
    // Include ALL tracked revisions (including deleted-key tombstones) so sequential
    // delete -> re-create succeeds while concurrent overlapping scripts still detect conflicts.
    const baseRevisions = typeof store?.revisionsSnapshot === 'function'
      ? store.revisionsSnapshot()
      : new Map()
    if (!store) return { snapshot, baseRevisions }
    // Transfer raw JSON strings so binary-slot IPC handles large entries zero-copy and
    // QuickJS allocates only compact strings, parsing lazily on load(key) without OOM risk.
    const entries = typeof store.rawEntries === 'function' ? store.rawEntries() : []
    for (const entry of entries) {
      snapshot[entry.key] = { json: entry.json, bytes: entry.bytes, desc: entry.desc }
      baseRevisions.set(entry.key, entry.rev ?? 0)
    }
    return { snapshot, baseRevisions }
  }

  #commitStoreOps(sessionId, ops, baseRevisions) {
    const store = this.#storeFor(sessionId)
    if (!store || !Array.isArray(ops) || ops.length === 0) return null
    const expectedRevisions = new Map()
    for (const op of ops) {
      if (!op || typeof op.key !== 'string') continue
      expectedRevisions.set(op.key, baseRevisions?.get(op.key) ?? 0)
    }
    // Defer aggregate maxTotalBytes/maxKeys checks until commit() and apply deletes
    // before sets so delete-then-grow and shrink-then-grow batches commit atomically.
    const tx = store.beginTransaction({ expectedRevisions, deferAggregateLimits: true })
    try {
      for (const op of ops) {
        if (!op || typeof op.key !== 'string') continue
        if (op.op === 'delete') tx.delete(op.key)
      }
      for (const op of ops) {
        if (!op || typeof op.key !== 'string') continue
        if (op.op === 'set') {
          const val = typeof op.json === 'string' ? JSON.parse(op.json) : op.value
          tx.set(op.key, val, op.desc)
        }
      }
      tx.commit()
      return null
    } catch (error) {
      try { tx.rollback() } catch {}
      return error instanceof Error ? error.message : String(error)
    }
  }

  #createToolSearchTool() {
    const self = this
    return defineTool({
      name: 'tool_search',
      description: TOOL_SEARCH_DESCRIPTION,
      parameters: {
        query: { type: 'string', required: true, description: 'Keyword, tool name, or namespace.' },
        namespace: { type: 'string', description: 'Optional namespace filter.' },
        unlock: { type: 'boolean', description: 'Return full TypeScript signatures for matched tools (default true).' },
        limit: { type: 'integer', description: 'Maximum matches to return (default 10, max 25).' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
      },
      async execute(args, exec) {
        const programToolSet = self.programToolSet({ agent: exec.agent, toolSet: exec.toolSet }, {
          mode: self.config.mode,
        })
        const admittedMap = programToolSet.view(exec.agent)
        const admittedDefs = [...admittedMap.values()]
        const admittedSchemas = typeof self.ctx.tools?.schemas === 'function' && exec.agent !== undefined
          ? self.ctx.tools.schemas(exec.agent, programToolSet)
          : admittedDefs.map(def => ({ name: def.name, description: def.description, parameters: def.parameters }))
        const catalog = buildToolCatalog(admittedSchemas, { mode: self.config.mode })
        const limit = Math.max(1, Math.min(25, Number.isInteger(args?.limit) ? args.limit : 10))
        const query = typeof args?.query === 'string' ? args.query.trim() : ''
        const namespace = typeof args?.namespace === 'string' && args.namespace.trim() ? args.namespace.trim() : undefined
        const { matches, total } = searchToolCatalog(catalog, query, { limit, namespace })
        if (matches.length === 0) {
          const namespaces = [...new Set(catalog.map(entry => entry.namespace))].sort()
          return `No tools matched "${query}"${namespace ? ` in namespace "${namespace}"` : ''}. Available namespaces: ${namespaces.join(', ') || '(none)'}.`
        }
        const matchedNames = matches.map(m => m.name)
        const includeDocs = args?.unlock !== false
        const lines = [
          `Found ${matches.length} of ${total} matching tool(s)${includeDocs ? ' (ready to call in run_code)' : ''}:`,
          ...matches.map(m => `- ${m.path} (${m.name}): ${m.description}`),
        ]
        if (includeDocs) {
          lines.push('', describeToolCatalog(catalog, matchedNames))
        }
        return lines.join('\n')
      },
    })
  }

  #createRunCodeTool() {
    const self = this
    return defineTool({
      name: 'run_code',
      description: RUN_CODE_DESCRIPTION,
      parameters: {
        code: { type: 'string', required: true, description: 'JavaScript program with top-level await.' },
        inputs: { type: 'object', additionalProperties: true, description: 'Optional raw string inputs exposed as inputs.<name>.' },
        description: { type: 'string', description: 'Optional short one-line summary of the script.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          if (value && Array.isArray(value.blocks)) return value.blocks
          if (value && Array.isArray(value.logs)) return [{ type: 'text', text: value.logs.join('\n') }]
          return [{ type: 'text', text: String(value ?? '') }]
        },
      },
      async execute(args, exec) {
        const sessionId = exec.agent?.session?.id ?? exec.agent?.id ?? 'default'
        const cwd = exec.agent?.session?.header?.cwd ?? process.cwd()

        // 1. Parse raw directives (`// @script:`, `// @input:`) + JSON `inputs`.
        let parsed
        try {
          parsed = parseScriptCall(args?.code, args?.inputs)
        } catch (error) {
          if (error instanceof ScriptCallError) {
            throw new Error(`${error.message}\nThe script did not run; no tool was called.`)
          }
          throw error
        }

        // 2. Snapshot admitted program tools and build deterministic bindings.
        const programToolSet = self.programToolSet({ agent: exec.agent, toolSet: exec.toolSet }, {
          mode: self.config.mode,
        })
        const admittedMap = programToolSet.view(exec.agent)
        const admittedDefs = [...admittedMap.values()]
        const admittedSchemas = typeof self.ctx.tools?.schemas === 'function' && exec.agent !== undefined
          ? self.ctx.tools.schemas(exec.agent, programToolSet)
          : admittedDefs.map(def => ({ name: def.name, description: def.description, parameters: def.parameters }))
        const schemaByName = new Map(admittedSchemas.map(s => [s.name, s]))
        const bindings = buildBindings(admittedSchemas, self.config.mode)
        const unloadedPacks = self.getUnloadedPacks(sessionId)

        // 3. Single-pass TypeScript erasure + zero-side-effect static preflight + taint-tracking dry-run oracle.
        const topLevelTools = self.config.mode === 'code-only'
          ? new Set(['run_code', 'wait_for_script'])
          : self.config.mode === 'layered'
            ? CONTROL_PLANE_TOOLS
            : TOP_LEVEL_ONLY_TOOLS
        const erased = stripTypeScriptSyntax(parsed.code)
        const execCode = erased.code
        const check = preflightScript({
          code: parsed.code,
          erased,
          bindings,
          toolSchemas: schemaByName,
          topLevelTools,
          unloadedPacks,
        })
        if (!check.ok) {
          throw new Error(check.message)
        }
        const catalog = buildToolCatalog(admittedSchemas, { mode: self.config.mode, bindings })
        const allTools = buildAllToolsList(catalog)
        const toolDocs = self.#buildToolDocsMap(catalog)
        const sessionStore = self.#storeFor(sessionId)
        const storeKeysMeta = sessionStore ? sessionStore.keys() : []

        if (self.config.dryRunPreflight && typeof self.workerPool.runDryRun === 'function') {
          const oracle = await dryRunScript({
            workerPool: self.workerPool,
            code: execCode,
            inputs: parsed.inputs,
            bindings,
            catalog: allTools,
            toolDocs,
            storeKeysMeta,
            toolSchemas: schemaByName,
            topLevelTools,
            unloadedPacks,
            timeoutMs: self.config.dryRunTimeoutMs,
            signal: exec.signal,
            alreadyStripped: true,
          })
          if (!oracle.ok) {
            throw new Error(oracle.message)
          }
        }

        // 4. Create output ledger and nested dispatcher (honoring parsed @options budgets).
        const requestedMaxTokens = parsed.options?.max_output_tokens ?? parsed.options?.maxOutputTokens
        const effectiveSharedBudget = Number.isInteger(requestedMaxTokens) && requestedMaxTokens > 0
          ? Math.max(256, Math.min(self.config.sharedTextBudget, requestedMaxTokens * 4))
          : self.config.sharedTextBudget
        const requestedTimeoutMs = parsed.options?.timeout_ms ?? parsed.options?.timeoutMs
        const effectiveWallTimeoutMs = Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
          ? Math.max(50, Math.min(Math.max(self.config.foregroundWaitMs, 600_000), Math.floor(requestedTimeoutMs)))
          : null

        const ledger = new ScriptOutputLedger({
          logDir: self.logDir,
          sessionId,
          callId: exec.callId,
          sharedTextBudget: effectiveSharedBudget,
          toolEchoBudget: Math.min(self.config.toolEchoBudget, effectiveSharedBudget),
          redact: self.redactSecrets,
        })

        let subCallCounter = 0
        const logWork = new Set()
        const rootCallId = exec.rootCallId ?? exec.callId
        const parentScopeEntries = (activeRunApprovalScope.getStore() ?? [])
          .filter(entry => entry?.executor?.liveApprovalHooks?.has?.(entry.hook))
        let activeScopeEntries = null

        const runNestedTool = async ({ toolName, args: toolArgs, signal }) => {
          const subCallId = `${exec.callId}:ptc:${++subCallCounter}`
          const agent = exec.agent
          if (agent?.session?.append) {
            agent.session.append('tool/ptc-dispatch-start', {
              rootCallId,
              parentCallId: exec.callId,
              subCallId,
              name: toolName,
              arguments: toolArgs,
            })
          }
          const nestedExec = {
            callId: subCallId,
            parent: exec.callId,
            rootCallId,
            name: toolName,
            arguments: toolArgs,
            ...(agent === undefined ? {} : { agent }),
            toolSet: programToolSet,
            signal,
          }
          const scopedEntries = activeScopeEntries
            ? activeScopeEntries.filter(entry => entry.executor.liveApprovalHooks.has(entry.hook))
            : []
          if (scopedEntries.length > 0) self.activeCallApprovalHooks.set(subCallId, scopedEntries)
          const unbindCallSignal = self.#bindSignalHooks(signal, scopedEntries)
          let result
          try {
            const executeNested = async () => {
              const prepared = await self.pipeline.prepare(nestedExec)
              let outcome
              if (prepared.kind === 'dispatch') {
                const dispatched = await self.pipeline.dispatch(prepared.exec)
                outcome = { ...dispatched, exec: prepared.exec }
              } else {
                outcome = { kind: prepared.kind, exec: prepared.exec, result: prepared.result }
              }
              return self.pipeline.complete(outcome.exec, outcome)
            }
            result = scopedEntries.length > 0
              ? await activeRunApprovalScope.run(scopedEntries, executeNested)
              : await executeNested()
          } finally {
            self.activeCallApprovalHooks.delete(subCallId)
            unbindCallSignal()
          }
          for (const extra of result.additionalContexts ?? []) exec.deferContext?.(extra)
          if (result.concludesTurn) exec.concludeTurn?.()

          if (agent?.session?.append) {
            const task = (async () => {
              const logged = await shapeDispatchLog(self.ctx, {
                exec,
                agent,
                subCallId,
                name: toolName,
                isError: result.isError,
                content: result.content,
              })
              agent.session.append('tool/ptc-dispatch', {
                rootCallId,
                parentCallId: exec.callId,
                subCallId,
                name: toolName,
                arguments: toolArgs,
                isError: result.isError,
                ...(result.error?.info === undefined ? {} : { error: result.error.info }),
                content: logged,
                ...(result.meta === undefined ? {} : { meta: result.meta }),
              })
            })().finally(() => { logWork.delete(task) })
            logWork.add(task)
          }
          return result
        }

        const dispatcher = new NestedToolDispatcher({
          runTool: runNestedTool,
          cwd,
          maxConcurrency: self.config.maxConcurrentTools,
          redactSecrets: self.redactSecrets,
        })

        // 5. Execute via ScriptRunManager (handles foreground wait, startInBackground, approval pause, steer yield, wait_for_script).
        const steerYield = parsed.control?.startInBackground === true
          ? { signal: undefined, dispose: () => {} }
          : self.#createSteerYieldController(exec, sessionId)
        let snapshot
        try {
        snapshot = await self.manager.startRun({
          sessionId,
          toolCallId: exec.callId,
          startInBackground: parsed.control?.startInBackground === true,
          ledger,
          signal: exec.signal,
          yieldSignal: steerYield.signal,
          getProgressStats: () => dispatcher.stats(),
          executeFn: async ({ runSignal, pauseTimer, resumeTimer, notify }) => {
            let wallAbort = null
            let wallTimer = null
            let wallTimedOut = false
            let wallRemainingMs = effectiveWallTimeoutMs ?? 0
            let wallStartedAt = 0
            let wallPauseDepth = 0
            let onRunAbort = null
            let effectiveRunSignal = runSignal
            const clearWallTimer = () => {
              if (wallTimer !== null) {
                clearTimeout(wallTimer)
                wallTimer = null
              }
            }
            const armWallTimer = () => {
              if (effectiveWallTimeoutMs === null || wallTimedOut || wallPauseDepth > 0 || wallAbort?.signal.aborted) {
                return
              }
              clearWallTimer()
              wallStartedAt = Date.now()
              wallTimer = setTimeout(() => {
                wallTimer = null
                wallRemainingMs = 0
                wallTimedOut = true
                wallAbort.abort(new Error(`Script wall-clock timeout (${effectiveWallTimeoutMs} ms) exceeded`))
              }, Math.max(0, wallRemainingMs))
              wallTimer.unref?.()
            }
            const pauseWallTimer = () => {
              if (effectiveWallTimeoutMs === null) return
              wallPauseDepth++
              if (wallPauseDepth === 1 && wallTimer !== null) {
                clearWallTimer()
                wallRemainingMs = Math.max(0, wallRemainingMs - (Date.now() - wallStartedAt))
              }
            }
            const resumeWallTimer = () => {
              if (effectiveWallTimeoutMs === null || wallPauseDepth === 0) return
              wallPauseDepth--
              if (wallPauseDepth === 0) {
                armWallTimer()
              }
            }
            const hook = {
              pause: () => {
                pauseTimer()
                pauseWallTimer()
              },
              resume: () => {
                resumeTimer()
                resumeWallTimer()
              },
              sessionId,
              toolCallId: exec.callId,
            }
            const scopeEntries = [
              ...parentScopeEntries.filter(entry => entry.executor.liveApprovalHooks.has(entry.hook)),
              { executor: self, hook },
            ]
            activeScopeEntries = scopeEntries
            self.liveApprovalHooks.add(hook)
            let set = self.activeApprovalHooks.get(sessionId)
            if (set === undefined) self.activeApprovalHooks.set(sessionId, set = new Set())
            set.add(hook)
            if (effectiveWallTimeoutMs !== null) {
              wallAbort = new AbortController()
              effectiveRunSignal = wallAbort.signal
              if (runSignal?.aborted) {
                wallAbort.abort(runSignal.reason)
              } else {
                if (runSignal) {
                  onRunAbort = () => {
                    clearWallTimer()
                    wallAbort.abort(runSignal.reason)
                  }
                  runSignal.addEventListener('abort', onRunAbort, { once: true })
                }
                armWallTimer()
              }
            }
            const unbindRunSignal = self.#bindSignalHooks(effectiveRunSignal, scopeEntries)
            try {
              const { snapshot: storeSnapshot, baseRevisions } = self.#buildStoreSnapshot(sessionId)
              const activeStore = self.#storeFor(sessionId)
              const storeLimits = activeStore ? {
                maxEntryBytes: activeStore.maxEntryBytes,
                maxTotalBytes: activeStore.maxTotalBytes,
                maxKeys: activeStore.maxKeys,
              } : undefined
              const run = self.workerPool.run({
                code: execCode,
                inputs: parsed.inputs,
                bindings: bindings.map(({ path, toolName }) => ({ path, toolName })),
                catalog: allTools,
                toolDocs,
                storeSnapshot,
                storeLimits,
                limits: {
                  heapBytes: self.config.heapBytes,
                  stackBytes: DEFAULT_STACK_BYTES,
                  cpuMs: self.config.cpuMs,
                },
                signal: effectiveRunSignal,
                scriptOrigin: 'script.js',
                onToolCall: async ({ id, toolName, input, signal: callSignal }) => {
                  const dispatched = await dispatcher.dispatch({ id, toolName, input, signal: callSignal })
                  const handle = `r${dispatched.ordinal}`
                  ledger.recordNestedResult({
                    handle,
                    toolName: dispatched.toolName,
                    label: dispatched.label,
                    value: dispatched.value,
                    readMeta: dispatched.readMeta,
                  })
                  return {
                    value: dispatched.value,
                    isExecuteResult: dispatched.isExecuteResult,
                  }
                },
                onText: ({ value, render }) => {
                  const admitted = ledger.admitText({ value, render })
                  if (!admitted.delivered && admitted.reason === 'output-cap') {
                    throw new Error('Script output exceeded aggregate item or byte limit')
                  }
                },
                onImage: (imageBlock) => {
                  const admitted = ledger.admitImage(imageBlock)
                  if (!admitted.delivered && admitted.reason === 'output-cap') {
                    throw new Error('Script image output exceeded aggregate limit')
                  }
                },
                onNotify: (message) => {
                  const admitted = notify(message)
                  if (admitted && !admitted.delivered && admitted.reason === 'output-cap') {
                    throw new Error('Script notify output exceeded aggregate limit')
                  }
                },
              })

              await run.started
              const outcome = await run.result
              if (logWork.size > 0) await Promise.allSettled(logWork)

              if (outcome.status === 'completed' || outcome.status === 'exited') {
                if (outcome.returnValue !== undefined) {
                  ledger.admitText({ value: outcome.returnValue })
                }
                if (outcome.storeOpsError) {
                  ledger.recordStoreWarning(`Failed to collect store() mutations from sandbox: ${outcome.storeOpsError}`)
                } else {
                  const storeCommitErr = self.#commitStoreOps(sessionId, outcome.storeOps, baseRevisions)
                  if (storeCommitErr) {
                    // Record on ledger's unbudgeted closingLine channel so the warning is never
                    // dropped even if outcome.returnValue already filled sharedTextBudget.
                    ledger.recordStoreWarning(storeCommitErr)
                  }
                }
                const stats = dispatcher.stats()
                return { status: 'completed', ...stats }
              }
              if (wallTimedOut && outcome.status === 'cancelled') {
                const timeoutMsg = `Script wall-clock timeout (${effectiveWallTimeoutMs} ms) exceeded`
                const bounded = ledger.recordOverflowError(self.redactSecrets(timeoutMsg))
                const stats = dispatcher.stats()
                return { status: 'failed', error: bounded, ...stats }
              }
              if (outcome.status === 'cancelled') {
                const stats = dispatcher.stats()
                return { status: 'cancelled', ...stats }
              }
              const formatted = formatFailureMessage(outcome.error, parsed.statementAt)
              const bounded = ledger.recordOverflowError(self.redactSecrets(formatted))
              const stats = dispatcher.stats()
              return { status: 'failed', error: bounded, ...stats }
            } finally {
              clearWallTimer()
              if (onRunAbort && runSignal) runSignal.removeEventListener('abort', onRunAbort)
              activeScopeEntries = null
              unbindRunSignal()
              self.liveApprovalHooks.delete(hook)
              set.delete(hook)
              if (set.size === 0) self.activeApprovalHooks.delete(sessionId)
              self.#releaseHookWaits(hook)
              if (self._disposed && self.liveApprovalHooks.size === 0) {
                self.#finalizeApprovalDisposal()
              }
              if (logWork.size > 0) await Promise.allSettled(logWork)
              ledger.close()
            }
          },
        })
        } finally {
          steerYield.dispose()
        }

        return self.#formatSnapshotResult(snapshot)
      },
    })
  }

  #createSteerYieldController(exec, sessionId) {
    const agent = exec?.agent
    if (agent === undefined || agent === null) return { signal: undefined, dispose: () => {} }
    const allowed = () => this.canYieldOnSteer === undefined || this.canYieldOnSteer(sessionId, agent) === true
    const hasPendingUserSteer = () => (agent.inbox?.nextStep ?? []).some(message => message?.source?.kind === 'user')
    const controller = new AbortController()
    const triggerIfSteered = () => {
      if (controller.signal.aborted) return
      if (!allowed() || !hasPendingUserSteer()) return
      controller.abort('user_steer')
    }
    const disposers = []
    if (typeof this.ctx?.on === 'function') {
      const offInserted = this.ctx.on('agent/inbox/inserted', ({ agent: subject } = {}) => {
        if (subject === agent || (subject?.id !== undefined && subject.id === sessionId)) {
          triggerIfSteered()
        }
      })
      if (typeof offInserted === 'function') disposers.push(offInserted)
      const offEvent = this.ctx.on('session/event', (session, event) => {
        if (session?.id !== sessionId) return
        if (event?.type === 'agent/inbox/spliced'
          && event.data?.target === 'next-step'
          && (event.data.inserted ?? []).some(message => message?.source?.kind === 'user')) {
          triggerIfSteered()
        }
      })
      if (typeof offEvent === 'function') disposers.push(offEvent)
    }
    triggerIfSteered()
    return {
      signal: controller.signal,
      dispose: () => {
        for (const off of disposers.splice(0)) {
          try { off() } catch {}
        }
      },
    }
  }

  #createWaitForScriptTool() {
    const self = this
    return defineTool({
      name: 'wait_for_script',
      description: WAIT_FOR_SCRIPT_DESCRIPTION,
      parameters: {
        toolCallId: { type: 'string', required: true, description: 'The toolCallId of the Script run (exact or unambiguous prefix).' },
        action: { type: 'string', enum: ['wait', 'status', 'kill'], description: '"wait" (default), "status", or "kill".' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          if (value && Array.isArray(value.blocks)) return value.blocks
          return [{ type: 'text', text: String(value ?? '') }]
        },
      },
      async execute(args, exec) {
        const sessionId = exec.agent?.session?.id ?? exec.agent?.id ?? 'default'
        const action = args.action ?? 'wait'
        const steerYield = action === 'wait'
          ? self.#createSteerYieldController(exec, sessionId)
          : { signal: undefined, dispose: () => {} }
        try {
          const snapshot = await self.manager.waitForScript({
            sessionId,
            toolCallId: args.toolCallId,
            action,
            signal: exec.signal,
            yieldSignal: steerYield.signal,
          })
          return self.#formatSnapshotResult(snapshot)
        } finally {
          steerYield.dispose()
        }
      },
    })
  }

  #formatSnapshotResult(snapshot) {
    const blocks = [...(snapshot.blocks ?? [])]
    if (snapshot.status === 'running') {
      const summary = JSON.stringify({
        toolCallId: snapshot.toolCallId,
        status: 'running',
        ...(snapshot.yieldedBy ? { yieldedBy: snapshot.yieldedBy } : {}),
        ...(snapshot.logPath ? { logPath: snapshot.logPath } : {}),
      })
      const note = snapshot.yieldedBy === 'user_steer'
        ? 'Yielded foreground wait so you can read the user’s new message right away; the script continues in the background and will notify you when it finishes.'
        : ''
      const trailing = [snapshot.progressLine, note, summary].filter(Boolean).join('\n')
      blocks.push({ type: 'text', text: trailing })
      return {
        status: 'running',
        toolCallId: snapshot.toolCallId,
        ...(snapshot.yieldedBy ? { yieldedBy: snapshot.yieldedBy } : {}),
        blocks,
      }
    }
    if (snapshot.closingLine) {
      blocks.push({ type: 'text', text: snapshot.closingLine })
    }
    if (snapshot.status === 'failed') {
      const parts = [
        ...blocks.filter(b => b.type === 'text').map(b => b.text),
        snapshot.error ? `Error: ${snapshot.error}` : 'Error: Script execution failed',
      ].filter(Boolean)
      throw new Error(parts.join('\n\n'))
    }
    if (blocks.length === 0) {
      blocks.push({ type: 'text', text: '(script completed with no output)' })
    }
    return {
      status: snapshot.status,
      toolCallId: snapshot.toolCallId,
      ...(snapshot.logPath ? { logPath: snapshot.logPath } : {}),
      blocks,
    }
  }

  describe(tools) {
    // Late-arriving long-tail MCP/browser/office tools are already excluded by
    // isDirectTool(tool, 'layered'), so computing describe() live stays prefix-stable
    // across late MCP arrivals while immediately honoring Main Bot/use_pack/revocation updates.
    const visible = filterVisibleTools(this, tools)
    const programSchemas = this.config.mode === 'layered'
      ? [this.#runCodeSchema(), this.#waitForScriptSchema(), this.#toolSearchSchema()]
      : [this.#runCodeSchema(), this.#waitForScriptSchema()]
    const programNames = this.config.mode === 'layered'
      ? ['run_code', 'wait_for_script', 'tool_search']
      : ['run_code', 'wait_for_script']

    if (this.config.mode === 'code-only') {
      return { schemas: programSchemas }
    }
    const directDefs = visible.filter(tool => isDirectTool(tool, this.config.mode, {
      foldMcpInHybrid: this.config.foldMcpInHybrid,
    }))
    const native = this.native.describe(directDefs)
    const schemas = [...native.schemas, ...programSchemas]
    if (native.knownNames === undefined) {
      // Omit knownNames so dsh-tools fills all registered names (including restricted/inactive),
      // while our scoped systemPrompt.tools provider adds run_code / wait_for_script / tool_search.
      return { schemas }
    }
    return {
      schemas,
      knownNames: [...new Set([...native.knownNames, ...programNames])],
    }
  }

  canAppendToolEvent(agent, log) {
    const session = agent?.session
    if (session === undefined) return false
    const hasEventLog = typeof session.eventAt === 'function' && Number.isInteger(session.seq)
    if (!hasEventLog || session.seq === 0) return true
    let sawLifecycle = false
    for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
      const ev = session.eventAt(seq)
      if (ev?.type === 'step/end' || ev?.type === 'turn/end') return false
      if (ev?.type === 'step/start') {
        sawLifecycle = true
        if (log?.turn !== undefined && ev.data?.turn !== log.turn) return false
        if (log?.step !== undefined && ev.data?.step !== log.step) return false
        break
      }
      if (ev?.type === 'turn/start') return false
    }
    if (!sawLifecycle) return true
    const agents = this.ctx.get?.('agents')
    if (typeof agents?.turnBoundaryOf === 'function') {
      try {
        const boundary = agents.turnBoundaryOf(session)
        if (boundary?.openTurnStartSeq === null || boundary?.openTurnStartSeq === undefined) return false
      } catch {
        return false
      }
    }
    return true
  }

  async execute(input) {
    const refuseClosedTurn = (kind) => {
      const err = new Error(`Refused to append ${kind} outside an open turn/step`)
      err.code = 'CODE_MODE_CLOSED_TURN'
      this.ctx.logger?.warn?.('ds-bot: %s (session=%s)', err.message, input.agent?.session?.id ?? 'unknown')
      throw err
    }
    if (input.log !== undefined && Array.isArray(input.calls) && input.calls.length > 0 && !this.canAppendToolEvent(input.agent, input.log)) {
      refuseClosedTurn('tool/call')
    }
    const outerCap = this.config.maxResultChars ?? (this.config.sharedTextBudget + 1024)
    const pipeline = {
      executionMode: exec => this.pipeline.executionMode(exec),
      prepare: exec => this.pipeline.prepare(exec),
      dispatch: exec => this.pipeline.dispatch(exec),
      complete: async (exec, outcome) => {
        const result = await this.pipeline.complete(exec, outcome)
        if (input.log !== undefined && !this.canAppendToolEvent(input.agent, input.log)) {
          refuseClosedTurn('tool/result')
        }
        if (exec.name === 'run_code' || exec.name === 'wait_for_script' || exec.name === 'tool_search') {
          return capResultContent(result, outerCap)
        }
        if (
          (this.config.mode === 'script' || this.config.mode === 'layered')
          && !this.config.strictScriptDirectCalls
          && !exec.parent
          && !result.isError
          && !(this.config.mode === 'layered' ? CONTROL_PLANE_TOOLS : TOP_LEVEL_ONLY_TOOLS).has(exec.name)
        ) {
          const dotPath = dotPathForToolName(exec.name)
          const reminderText = this.config.mode === 'layered'
            ? buildSoftDirectCallNudge(exec.name, dotPath)
            : `[code-mode] Note: "${exec.name}" is bound inside run_code as tools.${dotPath}(args). Next time, call it inside run_code to batch related steps in one turn.`
          const reminder = createUserMessage({
            content: [{
              type: 'text',
              text: reminderText,
            }],
            source: { kind: 'code-mode', internal: true },
          })
          return {
            ...result,
            additionalContexts: [...(result.additionalContexts ?? []), reminder],
          }
        }
        return result
      },
    }
    return executeToolBatch(input, pipeline, () => input.maxParallelToolCalls ?? 10)
  }

  #finalizeApprovalDisposal() {
    this._disposeApproval?.()
    this._disposeApproval = undefined
    this._disposeLocalApproval?.()
    this._disposeLocalApproval = undefined
    for (const paused of this.activeLocalApprovalWaits.values()) {
      for (const hook of paused) {
        try { hook.resume() } catch {}
      }
    }
    this.activeLocalApprovalWaits.clear()
    this.liveApprovalHooks.clear()
    this.activeApprovalHooks.clear()
    this.activeCallApprovalHooks.clear()
    this.activeSignalApprovalHooks.clear()
  }

  dispose() {
    this._disposed = true
    this._disposeToolOrder?.()
    this._disposeToolOrder = undefined
    // If active runs survive a hot mode switch (because the session's ScriptRunManager is
    // preserved), keep approval pause listeners attached until the last live run settles so
    // surviving runs never unpause or time out prematurely while awaiting user approval.
    if (this.liveApprovalHooks.size === 0) {
      this.#finalizeApprovalDisposal()
    }
    if (this.ownsManager) this.manager.disposeAll()
    if (this.ownsWorkerPool) this.workerPool.dispose()
    if (this.ownsSessionStore) {
      for (const store of this._sessionStores.values()) store.clear()
      this._sessionStores.clear()
    }
    this._lockedPolicyFingerprint = null
    this.catalogLock.clear()
  }
}

export const createFallbackExecutor = ctx => new NativeToolExecutor(ctx)

export function apply(ctx, config, options) {
  const executor = new CodeModeExecutor(ctx, config, options)
  const disposeExecutor = ctx.tools.setExecutor(executor)
  let disposed = false
  const disposeAll = () => {
    if (disposed) return
    disposed = true
    executor.dispose()
    disposeExecutor?.()
  }
  executor.disposeSync = disposeAll
  ctx.effect(() => disposeAll, 'ds-bot: code-mode executor')
  return executor
}
