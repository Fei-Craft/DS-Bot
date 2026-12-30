import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { request } from 'node:http'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { stdioBridgePath, wslStdioMcpServerSpec } from '../src/host/local-agents/mcp-bridge.js'

const EXPECTED_WSLENV = 'DSBOT_MCP_URL/w:DSBOT_MCP_TOKEN/w:ELECTRON_RUN_AS_NODE/w:NO_PROXY/w:no_proxy/w'

function httpPost(mcp, { headers = {}, body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(mcp.url)
    const req = request({
      hostname: url.hostname,
      port: url.port,
      path: '/mcp',
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: text }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

function startStdioBridge(mcp, specEnv = {}) {
  const bridge = stdioBridgePath()
  const child = spawn(process.execPath, [bridge], {
    shell: false,
    windowsHide: true,
    env: {
      PATH: process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? '',
      ...specEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const queue = []
  const waiters = []
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const msg = JSON.parse(trimmed)
    if (waiters.length > 0) waiters.shift()(msg)
    else queue.push(msg)
  })
  return {
    child,
    bridge,
    rpc: async (id, method, params = {}) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      while (true) {
        const msg = queue.length > 0 ? queue.shift() : await new Promise(r => waiters.push(r))
        if (msg.id === id) return msg
      }
    },
    close: () => {
      rl.close()
      try { child.stdin.end() } catch {}
      try { child.kill('SIGKILL') } catch {}
    },
  }
}

test('wslStdioMcpServerSpec builds minimal WSLENV interop descriptor without credentials in argv and surfaces mapping errors', async () => {
  const mcp = { url: 'http://127.0.0.1:45678/mcp', token: 'a'.repeat(64) }
  const spec = await wslStdioMcpServerSpec('Ubuntu', mcp, {
    extraArgs: ['--no-notification-stream'],
    execPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
    mapToGuest: async (hostPath, distro) => {
      assert.equal(distro, 'Ubuntu')
      assert.equal(hostPath, 'C:\\Program Files\\DS Bot\\DS Bot.exe')
      return '/mnt/c/Program Files/DS Bot/DS Bot.exe'
    },
  })
  assert.equal(spec.command, '/mnt/c/Program Files/DS Bot/DS Bot.exe')
  assert.equal(spec.args.length, 2)
  assert.equal(spec.args[1], '--no-notification-stream')
  assert.equal(spec.args.some(arg => arg.includes(mcp.token) || arg.includes(mcp.url)), false)
  assert.equal(spec.env.WSLENV, EXPECTED_WSLENV)
  assert.equal(spec.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(spec.env.DSBOT_MCP_URL, mcp.url)
  assert.equal(spec.env.DSBOT_MCP_TOKEN, mcp.token)
  assert.deepEqual(
    spec.envArray.map(e => e.name).sort(),
    ['DSBOT_MCP_TOKEN', 'DSBOT_MCP_URL', 'ELECTRON_RUN_AS_NODE', 'NO_PROXY', 'WSLENV', 'no_proxy'],
  )
  const wslEnvEntries = new Set(spec.env.WSLENV.split(':'))
  for (const entry of spec.envArray) {
    if (entry.name === 'WSLENV') continue
    assert.equal(wslEnvEntries.has(`${entry.name}/w`), true, `WSLENV forwards ${entry.name}/w`)
  }

  await assert.rejects(
    () => wslStdioMcpServerSpec('Ubuntu', mcp, {
      mapToGuest: async () => { throw new Error('interop disabled') },
    }),
    err => err.code === 'LOCAL_AGENT_ERROR' && /interop disabled/i.test(err.message),
  )
})

test('stdio MCP bridge completes initialize -> tools/list -> tools/call over loopback and handles dynamic tool revocation', async (t) => {
  let allowed = true
  const seenCalls = []
  const mcp = new LoopbackMcp(
    () => (allowed ? [{ name: 'wsl_echo', description: 'echo test', parameters: { type: 'object', properties: { text: { type: 'string' } } } }] : []),
    async ({ name, arguments: args }) => {
      if (!allowed) return { isError: true, text: `tool ${name} revoked` }
      seenCalls.push({ name, args })
      return { text: `echo:${args?.text ?? ''}` }
    },
  )
  await mcp.listen()
  t.after(() => mcp.close())

  assert.equal(new URL(mcp.url).hostname, '127.0.0.1')
  assert.match(mcp.token, /^[0-9a-f]{64}$/)

  const spec = await wslStdioMcpServerSpec('Ubuntu', mcp, {
    mapToGuest: async () => '/mnt/c/node.exe',
  })
  const client = startStdioBridge(mcp, spec.env)
  t.after(() => client.close())
  assert.ok(client.bridge.endsWith('mcp-stdio.js') || client.bridge.endsWith('mcp-stdio.mjs'))

  const init = await client.rpc(1, 'initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'wsl-test', version: '1.0' }, capabilities: {} })
  assert.ok(init.result, 'initialize succeeds via stdio bridge')

  const list = await client.rpc(2, 'tools/list', {})
  assert.deepEqual(list.result.tools.map(tool => tool.name), ['wsl_echo'])

  const called = await client.rpc(3, 'tools/call', { name: 'wsl_echo', arguments: { text: 'from-wsl' } })
  assert.equal(called.result.content[0].text, 'echo:from-wsl')
  assert.deepEqual(seenCalls, [{ name: 'wsl_echo', args: { text: 'from-wsl' } }])

  allowed = false
  const afterRevokeList = await client.rpc(4, 'tools/list', {})
  assert.deepEqual(afterRevokeList.result.tools, [])
  const afterRevokeCall = await client.rpc(5, 'tools/call', { name: 'wsl_echo', arguments: { text: 'blocked' } })
  assert.ok(afterRevokeCall.error || afterRevokeCall.result?.isError, 'revoked tool call is rejected')
})

test('LoopbackMcp enforces bearer auth, Origin/Host checks, and cross-session isolation', async (t) => {
  const mcpA = new LoopbackMcp(() => [{ name: 'tool_a', description: 'a', parameters: { type: 'object', properties: {} } }], async () => ({ text: 'a' }))
  const mcpB = new LoopbackMcp(() => [{ name: 'tool_b', description: 'b', parameters: { type: 'object', properties: {} } }], async () => ({ text: 'b' }))
  await mcpA.listen()
  await mcpB.listen()
  t.after(() => { mcpA.close(); mcpB.close() })

  const wrongToken = await httpPost(mcpA, { headers: { authorization: 'Bearer deadbeef' } })
  assert.equal(wrongToken.status, 401)
  const crossSession = await httpPost(mcpA, { headers: { authorization: `Bearer ${mcpB.token}` } })
  assert.equal(crossSession.status, 401)

  const badOrigin = await httpPost(mcpA, { headers: { authorization: `Bearer ${mcpA.token}`, origin: 'https://evil.example' } })
  assert.equal(badOrigin.status, 403)
  const badHost = await httpPost(mcpA, { headers: { authorization: `Bearer ${mcpA.token}`, host: 'attacker.example' } })
  assert.equal(badHost.status, 403)

  const ok = await httpPost(mcpA, { headers: { authorization: `Bearer ${mcpA.token}` } })
  assert.equal(ok.status, 200)
})
