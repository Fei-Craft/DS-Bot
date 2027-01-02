#!/usr/bin/env node
// Minimal Codex app-server JSON-RPC stdio protocol fixture for WSL2 tests.
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)

if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.166.0\n')
  process.exit(0)
}

if (args[0] === 'login' && args[1] === 'status') {
  const mode = process.env.FAKE_CODEX_AUTH ?? 'signed-in'
  if (mode === 'signed-out') {
    process.stdout.write('Not logged in\n')
    process.exit(1)
  }
  process.stdout.write('Logged in using ChatGPT\n')
  process.exit(0)
}

const send = obj => process.stdout.write(`${JSON.stringify(obj)}\n`)
let threadSeq = 0
let lastThreadId = null
const threads = new Map()

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try { req = JSON.parse(trimmed) } catch { return }
  const { id, method, params } = req
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { serverInfo: { name: 'fake-codex', version: '0.166.0' }, capabilities: {} } })
  } else if (method === 'model/list') {
    send({ jsonrpc: '2.0', id, result: { data: [{ id: 'gpt-5.4', name: 'GPT-5.4' }] } })
  } else if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') {
    const prev = params?.threadId ? threads.get(params.threadId) : undefined
    const threadId = method === 'thread/fork' ? `thread-${++threadSeq}` : (params?.threadId ?? `thread-${++threadSeq}`)
    const cwd = params?.cwd ?? prev?.cwd ?? process.cwd()
    const config = params?.config ?? prev?.config ?? null
    threads.set(threadId, { cwd, config })
    lastThreadId = threadId
    send({ jsonrpc: '2.0', id, result: { thread: { id: threadId, cwd } } })
  } else if (method === 'turn/start') {
    const threadId = params?.threadId ?? lastThreadId ?? 'thread-1'
    const state = threads.get(threadId)
    const turnId = 'turn-1'
    send({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } })
    const summary = JSON.stringify({
      cwd: params?.cwd ?? state?.cwd ?? process.cwd(),
      hasMcp: Boolean(state?.config?.mcp_servers),
    })
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId } } })
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, delta: summary } })
    send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId, item: { id: 'msg-1', type: 'agentMessage', text: summary } } })
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  } else if (method === 'turn/interrupt') {
    send({ jsonrpc: '2.0', id, result: { ok: true } })
  } else if (id !== undefined) {
    send({ jsonrpc: '2.0', id, result: {} })
  }
})
