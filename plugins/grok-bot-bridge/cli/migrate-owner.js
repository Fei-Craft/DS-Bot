#!/usr/bin/env node
// One-shot operator CLI to migrate existing URL-scoped job and idempotency
// records in a Bot's state directory to an explicit GROKBOT_BRIDGE_OWNER_ID
// before rotating the webhook URL.
//
// Reads the current webhook URL strictly from the environment
// (DSH_SECRET_GROKBOT_WEBHOOK_URL, or GROKBOT_BRIDGE_TEST_MODE=1 +
// GROKBOT_BRIDGE_TEST_HARNESS_URL) so secrets never appear in argv.
import { loadConfig, redact, STATE_DIR_ENV, OWNER_ID_ENV } from '../lib/config.js'
import { createLedger } from '../lib/ledger.js'
import { migrateOwnerScope } from '../lib/server-core.js'

function parseArgs(argv) {
  let stateDir
  let ownerId
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--state-dir') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error('--state-dir requires a directory path')
      }
      stateDir = next
      i += 1
    } else if (arg.startsWith('--state-dir=')) {
      stateDir = arg.slice('--state-dir='.length)
    } else if (arg === '--owner-id') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error('--owner-id requires a value')
      }
      ownerId = next
      i += 1
    } else if (arg.startsWith('--owner-id=')) {
      ownerId = arg.slice('--owner-id='.length)
    } else if (arg === '--help' || arg === '-h') {
      return { help: true }
    } else {
      throw new Error(`unexpected argument: ${arg}`)
    }
  }
  return { help: false, stateDir, ownerId }
}

async function main() {
  let parsed
  try {
    parsed = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`grok-bot-bridge migrate-owner: ${error.message}\n`)
    process.exit(2)
  }
  if (parsed.help) {
    process.stdout.write(
      'Usage: node cli/migrate-owner.js --state-dir <absolute-dir> --owner-id <id>\n'
      + 'Migrates job and request records matching the current webhook URL env\n'
      + '(DSH_SECRET_GROKBOT_WEBHOOK_URL or GROKBOT_BRIDGE_TEST_HARNESS_URL in test mode)\n'
      + 'to the stable GROKBOT_BRIDGE_OWNER_ID scope before rotating the webhook URL.\n'
      + '\n'
      + 'Prerequisites:\n'
      + '  1. Stop the old bridge MCP server and wait for in-flight delegations to drain.\n'
      + '  2. Pass the server\'s absolute state directory (must already be initialized).\n',
    )
    process.exit(0)
  }

  const env = { ...process.env }
  if (parsed.stateDir !== undefined) env[STATE_DIR_ENV] = parsed.stateDir
  if (parsed.ownerId !== undefined) env[OWNER_ID_ENV] = parsed.ownerId

  const config = loadConfig(env)
  try {
    if (!config.stateDirConfigured) {
      throw new Error(`${STATE_DIR_ENV} (or --state-dir) is required`)
    }
    const ledger = createLedger({ stateDir: config.stateDir, redact: (text) => redact(text, config) })
    await ledger.assertInitialized()
    const summary = await migrateOwnerScope({ config, ledger })
    process.stdout.write(`${JSON.stringify({ ok: true, ...summary })}\n`)
  } catch (error) {
    const msg = redact(error?.message ?? String(error), config)
    process.stderr.write(`grok-bot-bridge migrate-owner: ${msg}\n`)
    process.exit(1)
  }
}

await main()
