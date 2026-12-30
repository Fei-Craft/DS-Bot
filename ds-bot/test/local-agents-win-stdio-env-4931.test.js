import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpEngine, serversFor } from '../src/host/local-agents/acp.js'
import { teamMcpConfig } from '../src/host/local-agents/codex.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { WINDOWS_STDIO_BASE_ENV_KEYS, stdioBridgePath, windowsStdioBaseEnv } from '../src/host/local-agents/mcp-bridge.js'

const FAKE_ACP = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
const MCP_STDIO = fileURLToPath(new URL('../src/host/local-agents/mcp-stdio.js', import.meta.url))

const SAMPLE_MCP = { url: 'http://127.0.0.1:43210/mcp', token: 'bridge-test-token' }

test('windowsStdioBaseEnv forwards only minimal non-sensitive Windows base vars on win32 (#4931)', () => {
  const parentEnv = {
    SystemRoot: 'D:\\WinNT',
    WINDIR: 'D:\\WinNT',
    SystemDrive: 'D:',
    ComSpec: 'D:\\WinNT\\System32\\cmd.exe',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    TEMP: 'D:\\Temp',
    TMP: 'D:\\Tmp',
    // Sensitive / unrelated variables that must never cross into stdio MCP specs:
    OPENAI_API_KEY: 'test-openai-placeholder',
    DEEPSEEK_API_KEY: 'test-deepseek-placeholder',
    ANTHROPIC_API_KEY: 'test-anthropic-placeholder',
    GEMINI_API_KEY: 'test-gemini-placeholder',
    DS_BOT_API_TOKEN: 'test-dsbot-placeholder',
    DSH_SECRET_DEMO: 'test-dsh-secret-placeholder',
    GITHUB_TOKEN: 'test-github-placeholder',
    AWS_SECRET_ACCESS_KEY: 'test-aws-placeholder',
    PATH: 'D:\\Tools\\bin;D:\\WinNT\\System32',
    USERPROFILE: 'D:\\Profiles\\example',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NODE_USE_ENV_PROXY: '1',
    NODE_OPTIONS: '--max-old-space-size=4096',
  }

  const result = windowsStdioBaseEnv({ platform: 'win32', env: parentEnv })
  assert.deepEqual(result, [
    { name: 'SystemRoot', value: 'D:\\WinNT' },
    { name: 'WINDIR', value: 'D:\\WinNT' },
    { name: 'SystemDrive', value: 'D:' },
    { name: 'ComSpec', value: 'D:\\WinNT\\System32\\cmd.exe' },
    { name: 'PATHEXT', value: '.COM;.EXE;.BAT;.CMD' },
    { name: 'TEMP', value: 'D:\\Temp' },
    { name: 'TMP', value: 'D:\\Tmp' },
  ])
  assert.deepEqual(result.map(entry => entry.name), [...WINDOWS_STDIO_BASE_ENV_KEYS])
})

test('windowsStdioBaseEnv matches Windows env keys case-insensitively, deduplicates, and skips empty values', () => {
  const mixedCase = windowsStdioBaseEnv({
    platform: 'win32',
    env: {
      SYSTEMROOT: 'E:\\Windows',
      systemroot: 'F:\\IgnoredDuplicate',
      windir: 'E:\\Windows',
      systemdrive: 'E:',
      comspec: 'E:\\Windows\\System32\\cmd.exe',
      pathext: '.EXE;.CMD',
      temp: '   ',
      TMP: '',
    },
  })
  assert.deepEqual(mixedCase, [
    { name: 'SystemRoot', value: 'E:\\Windows' },
    { name: 'WINDIR', value: 'E:\\Windows' },
    { name: 'SystemDrive', value: 'E:' },
    { name: 'ComSpec', value: 'E:\\Windows\\System32\\cmd.exe' },
    { name: 'PATHEXT', value: '.EXE;.CMD' },
  ])

  // Canonical casing wins when multiple case variants coexist; empty canonical falls through to non-empty variant.
  const canonicalWins = windowsStdioBaseEnv({
    platform: 'win32',
    env: {
      SYSTEMROOT: 'E:\\Fallback',
      SystemRoot: 'D:\\Canonical',
      WINDIR: '',
      windir: 'D:\\Canonical',
    },
  })
  assert.deepEqual(canonicalWins, [
    { name: 'SystemRoot', value: 'D:\\Canonical' },
    { name: 'WINDIR', value: 'D:\\Canonical' },
  ])

  // Missing SystemRoot is never fabricated with a hardcoded drive path (e.g. C:\Windows).
  const onlyWindir = windowsStdioBaseEnv({
    platform: 'win32',
    env: { WINDIR: 'D:\\CustomWin' },
  })
  assert.deepEqual(onlyWindir, [{ name: 'WINDIR', value: 'D:\\CustomWin' }])

  // Null-prototype, empty, and null env objects work safely without throwing.
  const nullProto = Object.assign(Object.create(null), { SYSTEMROOT: 'D:\\NullProtoWin', TEMP: undefined })
  assert.deepEqual(windowsStdioBaseEnv({ platform: 'win32', env: nullProto }), [
    { name: 'SystemRoot', value: 'D:\\NullProtoWin' },
  ])
  assert.deepEqual(windowsStdioBaseEnv({ platform: 'win32', env: {} }), [])
  assert.deepEqual(windowsStdioBaseEnv({ platform: 'win32', env: { SystemRoot: undefined } }), [])
  assert.deepEqual(windowsStdioBaseEnv({ platform: 'win32', env: null }), [])
  assert.equal(Array.isArray(windowsStdioBaseEnv(null)), true)
})

test('windowsStdioBaseEnv returns empty on non-Windows platforms', () => {
  const env = {
    SystemRoot: 'C:\\Windows',
    SYSTEMROOT: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    TEMP: '/tmp',
    TMP: '/tmp',
  }
  for (const platform of ['darwin', 'linux', 'freebsd']) {
    assert.deepEqual(windowsStdioBaseEnv({ platform, env }), [])
  }
})

test('serversFor injects Windows minimal base env in stdio mode without leaking secrets or altering non-Windows/http/none', () => {
  const hostEnv = {
    SYSTEMROOT: 'D:\\WinSys',
    windir: 'D:\\WinSys',
    SystemDrive: 'D:',
    ComSpec: 'D:\\WinSys\\System32\\cmd.exe',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    TEMP: 'D:\\Temp',
    TMP: 'D:\\Temp',
    OPENAI_API_KEY: 'test-openai-placeholder',
    DEEPSEEK_API_KEY: 'test-deepseek-placeholder',
    PATH: 'D:\\bin',
  }

  const winStdio = serversFor(SAMPLE_MCP, 'stdio', 'dsbot', { platform: 'win32', env: hostEnv })
  assert.equal(winStdio.length, 1)
  assert.equal(winStdio[0].name, 'dsbot')
  assert.equal('type' in winStdio[0], false)
  assert.equal(winStdio[0].command, process.execPath)
  assert.deepEqual(winStdio[0].args, [stdioBridgePath()])
  assert.deepEqual(winStdio[0].env, [
    { name: 'SystemRoot', value: 'D:\\WinSys' },
    { name: 'WINDIR', value: 'D:\\WinSys' },
    { name: 'SystemDrive', value: 'D:' },
    { name: 'ComSpec', value: 'D:\\WinSys\\System32\\cmd.exe' },
    { name: 'PATHEXT', value: '.COM;.EXE;.BAT;.CMD' },
    { name: 'TEMP', value: 'D:\\Temp' },
    { name: 'TMP', value: 'D:\\Temp' },
    { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
    { name: 'DSBOT_MCP_URL', value: SAMPLE_MCP.url },
    { name: 'DSBOT_MCP_TOKEN', value: SAMPLE_MCP.token },
  ])
  const winKeys = winStdio[0].env.map(entry => entry.name)
  assert.equal(new Set(winKeys.map(k => k.toUpperCase())).size, winKeys.length, 'no duplicate case-insensitive env keys')
  for (const forbidden of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'PATH']) {
    assert.equal(winKeys.includes(forbidden), false, `${forbidden} must not leak`)
  }

  for (const platform of ['darwin', 'linux']) {
    const posixStdio = serversFor(SAMPLE_MCP, 'stdio', 'dsbot', { platform, env: hostEnv })
    assert.deepEqual(posixStdio[0].env, [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'DSBOT_MCP_URL', value: SAMPLE_MCP.url },
      { name: 'DSBOT_MCP_TOKEN', value: SAMPLE_MCP.token },
    ])
  }

  const winHttp = serversFor(SAMPLE_MCP, 'http', 'dsbot', { platform: 'win32', env: hostEnv })
  assert.deepEqual(winHttp, [{
    type: 'http',
    name: 'dsbot',
    url: SAMPLE_MCP.url,
    headers: [{ name: 'Authorization', value: `Bearer ${SAMPLE_MCP.token}` }],
  }])
  assert.deepEqual(serversFor(SAMPLE_MCP, 'none', 'dsbot', { platform: 'win32', env: hostEnv }), [])
  assert.deepEqual(serversFor(undefined, 'stdio', 'dsbot', { platform: 'win32', env: hostEnv }), [])
})

test('teamMcpConfig injects Windows minimal base env on win32 and stays unchanged on non-Windows', () => {
  const hostEnv = {
    SYSTEMROOT: 'D:\\WinSys',
    WINDIR: 'D:\\WinSys',
    SystemDrive: 'D:',
    OPENAI_API_KEY: 'test-openai-placeholder',
    DEEPSEEK_API_KEY: 'test-deepseek-placeholder',
    PATH: 'D:\\bin',
  }

  const winCfg = teamMcpConfig(SAMPLE_MCP, { platform: 'win32', env: hostEnv })
  assert.deepEqual(winCfg.config.mcp_servers.dsbot.env, {
    SystemRoot: 'D:\\WinSys',
    WINDIR: 'D:\\WinSys',
    SystemDrive: 'D:',
    ELECTRON_RUN_AS_NODE: '1',
    DSBOT_MCP_URL: SAMPLE_MCP.url,
    DSBOT_MCP_TOKEN: SAMPLE_MCP.token,
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
  })

  for (const platform of ['darwin', 'linux']) {
    const posixCfg = teamMcpConfig(SAMPLE_MCP, { platform, env: hostEnv })
    assert.deepEqual(posixCfg.config.mcp_servers.dsbot.env, {
      ELECTRON_RUN_AS_NODE: '1',
      DSBOT_MCP_URL: SAMPLE_MCP.url,
      DSBOT_MCP_TOKEN: SAMPLE_MCP.token,
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
    })
  }
  assert.deepEqual(teamMcpConfig(undefined, { platform: 'win32', env: hostEnv }), {})
})

async function runBridgeHandshake(command, args, env) {
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = once(child, 'close').catch(() => {})
  const pending = new Map()
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  const failAll = (reason) => {
    for (const [id, settle] of pending) {
      pending.delete(id)
      settle({ error: { code: -32603, message: reason } })
    }
  }
  child.once('error', err => failAll(`bridge spawn error: ${err.message}`))
  child.once('close', (code, signal) => failAll(`bridge exited early (code=${code}, signal=${signal}): ${stderr}`))
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed === '') return
    const msg = JSON.parse(trimmed)
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  })
  const rpc = (id, method, params = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`stdio MCP ${method} timed out: ${stderr}`))
    }, 10_000)
    pending.set(id, (msg) => {
      clearTimeout(timer)
      if (msg.error) reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`))
      else resolve(msg.result)
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  try {
    const init = await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'replacement-env-test', version: '1' },
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    const listed = await rpc(2, 'tools/list', {})
    return { init, tools: (listed.tools ?? []).map(tool => tool.name) }
  } finally {
    lines.close()
    child.stdin.end()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  }
}

test('mcp-stdio.js completes initialize and tools/list with a replacement env built solely by serversFor(mcp, "stdio")', async (t) => {
  const mcp = new LoopbackMcp(() => [{ name: 'list_bots', description: 'List bots' }])
  await mcp.listen()
  t.after(() => mcp.close())

  const [server] = serversFor(mcp, 'stdio')
  // True replacement environment (no ...process.env), mirroring Doubao CLI / rmcp mcp_helper.
  const replacementEnv = Object.fromEntries(server.env.map(({ name, value }) => [name, value]))
  const { tools } = await runBridgeHandshake(server.command, server.args, replacementEnv)
  assert.deepEqual(tools, ['list_bots'])
})

test('mcp-stdio.js bypasses inherited HTTP_PROXY / ALL_PROXY for loopback MCP traffic', async (t) => {
  let proxyHits = 0
  const proxy = createServer((req, res) => {
    proxyHits += 1
    res.writeHead(502, { connection: 'close' }).end('proxy blocked')
  })
  proxy.on('connect', (_req, socket) => {
    proxyHits += 1
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => {
    proxy.closeAllConnections()
    proxy.close()
  })

  const mcp = new LoopbackMcp(() => [{ name: 'delegate_work', description: 'Delegate work' }])
  await mcp.listen()
  t.after(() => mcp.close())

  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
  const { tools } = await runBridgeHandshake(process.execPath, [MCP_STDIO], {
    ...process.env,
    DSBOT_MCP_URL: mcp.url,
    DSBOT_MCP_TOKEN: mcp.token,
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    NO_PROXY: 'other.example',
    ...(process.platform === 'win32' ? {} : { http_proxy: proxyUrl, all_proxy: proxyUrl, no_proxy: '' }),
  })
  assert.deepEqual(tools, ['delegate_work'])
  assert.equal(proxyHits, 0)
})

test('AcpEngine stdio session/new and session/load preserve mcpMode=stdio and never leak parent secrets in mcpServers[].env', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-4931-'))
  const record = join(dir, 'calls.jsonl')
  const prevOpenAi = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'test-openai-placeholder'
  t.after(() => {
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevOpenAi
    rmSync(dir, { recursive: true, force: true })
  })

  const mcp = new LoopbackMcp(() => [{ name: 'list_bots', description: 'List bots' }])
  await mcp.listen()
  t.after(() => mcp.close())

  const engine = new AcpEngine('local-acp-fake', {
    name: 'Fake ACP',
    command: process.execPath,
    args: [FAKE_ACP, '--no-http-mcp', '--record', record],
  }, { findExecutable: p => p })
  t.after(() => engine.close())

  const opened = await engine.open('s1', { cwd: dir, mcp })
  assert.equal(engine.caps.mcpMode, 'stdio')
  await engine.closeSession(opened)
  const resumed = await engine.open('s1', { cwd: dir, mcp, resumeId: opened.acpSessionId })
  assert.equal(resumed.resumed, true)
  assert.equal(engine.caps.mcpMode, 'stdio')

  const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const newCall = calls.find(entry => entry.method === 'session/new')
  const loadCall = calls.find(entry => entry.method === 'session/load')
  for (const call of [newCall, loadCall]) {
    assert.ok(call !== undefined)
    const server = call.params.mcpServers[0]
    assert.equal('type' in server, false)
    const keys = server.env.map(item => item.name)
    assert.equal(keys.includes('OPENAI_API_KEY'), false)
    assert.equal(keys.includes('ELECTRON_RUN_AS_NODE'), true)
    assert.equal(keys.includes('DSBOT_MCP_URL'), true)
    assert.equal(keys.includes('DSBOT_MCP_TOKEN'), true)
    if (process.platform === 'win32' && process.env.SystemRoot) {
      assert.equal(keys.includes('SystemRoot'), true)
    } else if (process.platform !== 'win32') {
      assert.equal(keys.includes('SystemRoot'), false)
    }
  }
})
