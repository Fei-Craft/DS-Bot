#!/usr/bin/env node
// grok-bot-bridge MCP server entry point.
// stdout is JSON-RPC only; every log line goes to stderr, secret-redacted.
import { loadConfig, redact } from './lib/config.js'
import { createLedger } from './lib/ledger.js'
import { createBridge, migrateOwnerScope, ownerScopeOf } from './lib/server-core.js'
import { serveStdio } from './lib/mcp-stdio.js'

const SERVER_INFO = { name: 'grok-bot-bridge-mcp', version: '0.1.0' }
const CAPABILITIES = { tools: { listChanged: false } }
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]

function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested
  }
  return LATEST_PROTOCOL_VERSION
}

const config = loadConfig()

function log(message) {
  process.stderr.write(`[grokbot-bridge] ${redact(message, config)}\n`)
}

async function main() {
  const ledger = createLedger({ stateDir: config.stateDir, redact: (text) => redact(text, config) })
  let stateDirError
  if (config.stateDirConfigured) {
    try {
      await ledger.ensureDirs({ verifyPublication: true })
    } catch (error) {
      stateDirError = Object.assign(new Error(`cannot initialize the state directory: ${error.message}`), {
        code: 'state_dir_unavailable',
      })
    }
  }
  let ownerScopeAdopted = false
  if (!stateDirError && config.adoptUrlScope && !config.testModeConflict && !config.ownerIdInvalid && !config.ownerMigrationInvalid) {
    try {
      const summary = await migrateOwnerScope({ config, ledger })
      ownerScopeAdopted = true
      if (summary.jobsMigrated > 0 || summary.requestsMigrated > 0) {
        log(`migrated ${summary.jobsMigrated} job(s) and ${summary.requestsMigrated} request(s) from URL scope to GROKBOT_BRIDGE_OWNER_ID`)
      }
    } catch (error) {
      log(`owner scope migration failed: ${error?.message ?? String(error)}`)
    }
  }

  if (config.testModeConflict) {
    log('REFUSING WORK: test mode coexists with production secrets — delegate will fail closed')
  }
  if (config.testHarness) {
    log('test harness mode — submissions go to the loopback test URL with the fake test key, never production')
  }
  if (!config.webhookUrl && config.problems.length === 0) {
    log('webhook not configured — delegate will fail closed until secrets are injected')
  }
  for (const warning of config.warnings ?? []) log(`config warning: ${warning}`)
  for (const problem of config.problems) log(`config problem: ${problem}`)

  let unregisterServer = null
  if (!stateDirError && config.stateDirConfigured) {
    try {
      unregisterServer = await ledger.registerServer({ ownerScope: ownerScopeOf(config) })
    } catch (error) {
      log(`failed to register active server marker; refusing to start: ${error?.message ?? String(error)}`)
      throw error
    }
  }

  const bridge = createBridge({
    config,
    ledger,
    fetchImpl: undefined,
    notify: (message) => log(message),
    ownerScopeAdopted,
  })

  async function handleRequest(message, _mode, { signal, eofSignal } = {}) {
    const method = message.method
    if (method === 'initialize') {
      return {
        protocolVersion: negotiateProtocolVersion(message.params?.protocolVersion),
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
      }
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return undefined
    }
    if (method === 'ping') {
      return {}
    }
    if (method === 'tools/list') {
      return { tools: bridge.tools }
    }
    if (method === 'tools/call') {
      const name = message.params?.name
      const args = message.params?.arguments ?? {}
      if (typeof name !== 'string') {
        const error = new Error('tools/call requires a tool name')
        error.rpcCode = -32602
        throw error
      }
      // `wait` aborts on either explicit cancellation or stdin EOF (so an
      // orphaned server never lingers up to 15 minutes). `delegate` aborts on
      // explicit notifications/cancelled while still draining on piped stdin EOF.
      const toolSignal = name === 'wait' && eofSignal
        ? (signal ? AbortSignal.any([signal, eofSignal]) : eofSignal)
        : signal
      try {
        if (stateDirError && bridge.tools.some((tool) => tool.name === name)) throw stateDirError
        const out = await bridge.callTool(name, args, { signal: toolSignal })
        return {
          content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
          isError: false,
        }
      } catch (error) {
        if (error?.code === 'cancelled' && toolSignal?.aborted) {
          return undefined
        }
        if (error?.code === 'unknown_tool') {
          // Protocol-level errors must never carry secrets either — redact
          // before they reach the wire, same as tool result text.
          const rpcError = new Error(redact(String(error.message), config))
          rpcError.rpcCode = -32602
          throw rpcError
        }
        // Every tool-level failure is a result, not a protocol error: the
        // caller must be able to read what happened without a client abort.
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              error: redact(String(error?.message ?? 'tool error'), config),
              code: error?.code ?? 'error',
            }, null, 2),
          }],
          isError: true,
        }
      }
    }
    if (typeof method === 'string' && method.startsWith('notifications/')) {
      return undefined
    }
    const error = new Error(`method not found: ${method}`)
    error.rpcCode = -32601
    throw error
  }

  const stdio = serveStdio({ handleRequest })
  log(`server ready (stateDir: ${config.stateDir})`)
  try {
    await stdio.done
  } finally {
    await unregisterServer?.()
  }
  process.stdout.write('', () => process.exit(0))
}

process.on('uncaughtException', (error) => {
  process.stderr.write(`[grokbot-bridge] uncaught: ${redact(String(error?.message ?? error), config)}\n`)
  process.exit(1)
})
process.on('unhandledRejection', (error) => {
  process.stderr.write(`[grokbot-bridge] unhandled rejection: ${redact(String(error?.message ?? error), config)}\n`)
})

main().catch((error) => {
  process.stderr.write(`[grokbot-bridge] fatal: ${redact(String(error?.message ?? error), config)}\n`)
  process.exit(1)
})
