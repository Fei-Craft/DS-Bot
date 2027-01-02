#!/usr/bin/env node
// Minimal Claude Code stream-json protocol fixture for WSL2 unit/integration tests.
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)

if (args.includes('--version')) {
  process.stdout.write('2.1.10 (Claude Code)\n')
  process.exit(0)
}

if (args[0] === 'auth' && args[1] === 'status') {
  const mode = process.env.FAKE_CLAUDE_AUTH ?? 'signed-in'
  if (mode === 'signed-out') {
    process.stdout.write(JSON.stringify({ loggedIn: false }) + '\n')
    process.exit(1)
  }
  process.stdout.write(JSON.stringify({ loggedIn: true, email: 'wsl@example.invalid' }) + '\n')
  process.exit(0)
}

let mcpConfig = null
const mcpIdx = args.indexOf('--mcp-config')
if (mcpIdx !== -1 && args[mcpIdx + 1]) {
  try {
    mcpConfig = JSON.parse(readFileSync(args[mcpIdx + 1], 'utf8'))
  } catch {
    mcpConfig = { raw: args[mcpIdx + 1] }
  }
}

const addDirs = []
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--add-dir' && args[i + 1]) addDirs.push(args[i + 1])
}

const sysFileIdx = args.indexOf('--append-system-prompt-file')
const systemPromptFromFile = sysFileIdx !== -1 && args[sysFileIdx + 1]
  ? readFileSync(args[sysFileIdx + 1], 'utf8')
  : null

const send = obj => process.stdout.write(`${JSON.stringify(obj)}\n`)

process.on('SIGTERM', () => {
  if (process.env.FAKE_IGNORE_TERM === '1') return
  process.exit(143)
})

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }
  if (msg.type === 'user') {
    const reply = JSON.stringify({
      cwd: process.cwd(),
      addDirs,
      hasMcpConfig: mcpConfig !== null,
      mcpServers: mcpConfig?.mcpServers ? Object.keys(mcpConfig.mcpServers) : [],
      systemPromptLen: systemPromptFromFile?.length ?? 0,
    })
    send({ type: 'system', subtype: 'init', session_id: 'fake-claude-session-1', model: 'claude-sonnet-4-5' })
    send({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } })
    send({ type: 'result', subtype: 'success', is_error: false, session_id: 'fake-claude-session-1', result: reply })
  }
})
