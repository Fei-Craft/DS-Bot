#!/usr/bin/env node
// Minimal ACP JSON-RPC stdio protocol fixture for WSL2 tests.
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)

if (args.includes('--version')) {
  process.stdout.write('opencode 1.2.3\n')
  process.exit(0)
}

const send = obj => process.stdout.write(`${JSON.stringify(obj)}\n`)
let sessionSeq = 0
let lastSession = null

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try { req = JSON.parse(trimmed) } catch { return }
  const { id, method, params } = req
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-acp', version: '1.2.3' },
        agentCapabilities: { loadSession: true, mcpCapabilities: { stdio: true, http: false } },
      },
    })
  } else if (method === 'session/new' || method === 'session/load') {
    const sessionId = params?.sessionId ?? `sess-${++sessionSeq}`
    lastSession = { sessionId, cwd: params?.cwd ?? process.cwd(), mcpServers: params?.mcpServers ?? [] }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        models: {
          currentModelId: 'default',
          availableModels: [
            { modelId: 'default', name: 'CLI default' },
            { modelId: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
          ],
        },
      },
    })
  } else if (method === 'session/prompt') {
    const text = JSON.stringify({
      cwd: lastSession?.cwd ?? process.cwd(),
      mcpCount: lastSession?.mcpServers?.length ?? 0,
      mcpNames: (lastSession?.mcpServers ?? []).map(s => s.name),
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params?.sessionId ?? lastSession?.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      },
    })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
  } else if (method === 'session/cancel') {
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} })
  } else if (id !== undefined) {
    send({ jsonrpc: '2.0', id, result: {} })
  }
})
