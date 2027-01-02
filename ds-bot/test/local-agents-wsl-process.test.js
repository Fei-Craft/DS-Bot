import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { cleanEnv, isDroppedEnvKey } from '../src/host/local-agents/discover.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { engineOf } from '../src/host/local-agents/engines.js'
import { wslHostEnv } from '../src/host/local-agents/wsl.js'
import {
  WSL_LAUNCH_WRAPPER,
  WSL_TERMINATE_SCRIPT,
  buildWslMcpStdioDescriptor,
  removeWslPrivateDir,
  sanitizeWslGuestEnv,
  spawnWslAgent,
  terminateWslChild,
  waitForWslTeardown,
  writeWslPrivateFile,
} from '../src/host/local-agents/wsl-process.js'
import { UBUNTU_CLAUDE_ROUTE, UBUNTU_CODEX_ROUTE, UBUNTU_OPENCODE_ROUTE } from './fixtures/wsl-agents/samples.js'

const EXPECTED_WSLENV = 'DSBOT_MCP_URL/w:DSBOT_MCP_TOKEN/w:ELECTRON_RUN_AS_NODE/w:NO_PROXY/w:no_proxy/w'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, 'fixtures', 'wsl-agents')

function runNodeFixture(script, args = [], { env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(FIXTURES, script), ...args], {
      shell: false,
      windowsHide: true,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

function readJsonLines(stream) {
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  const queue = []
  const waiters = []
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const parsed = JSON.parse(trimmed)
    if (waiters.length > 0) waiters.shift()(parsed)
    else queue.push(parsed)
  })
  return {
    next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => waiters.push(r))),
    close: () => rl.close(),
  }
}

test('sanitizeWslGuestEnv strips host secrets, proxies, NODE_OPTIONS, and WSLENV while preserving safe engine vars', () => {
  const pairs = sanitizeWslGuestEnv({
    CLINE_SESSION_BACKEND_MODE: 'local',
    CUSTOM_FLAG: 'yes',
    PATH: '/evil',
    HOME: '/evil',
    WSLENV: 'BAD/u',
    NODE_OPTIONS: '--require /evil.js',
    OPENAI_API_KEY: 'sk-123',
    ANTHROPIC_API_KEY: 'ant-123',
    DS_BOT_WORKSPACE: 'H:\\x',
    DSH_SECRET_FOO: 'secret',
    HTTP_PROXY: 'http://127.0.0.1:8888',
    GIT_CONFIG_COUNT: '1',
    NULL_VAL: 'a\0b',
  }, { probe: true })
  assert.deepEqual(pairs, ['CLINE_SESSION_BACKEND_MODE=local', 'CUSTOM_FLAG=yes', 'MISE_OFFLINE=1'])
})

test('writeWslPrivateFile and removeWslPrivateDir enforce safe filenames and private dsb-wsl-* directory bounds', async () => {
  const calls = []
  const execWsl = async (_exe, args, opts) => {
    calls.push({ args, stdinData: opts?.stdinData })
    return { ok: true, stdout: Buffer.from('/home/user/.cache/ds-bot-wsl/dsb-wsl-0123456789abcdef\0/home/user/.cache/ds-bot-wsl/dsb-wsl-0123456789abcdef/mcp.json\0'), stderr: Buffer.alloc(0) }
  }

  await assert.rejects(
    () => writeWslPrivateFile('Ubuntu', { filename: '../escape.json', content: '{}', wslExe: 'C:\\Windows\\System32\\wsl.exe', execWsl }),
    /Invalid WSL private filename/,
  )

  const created = await writeWslPrivateFile('Ubuntu', {
    filename: 'mcp.json',
    content: '{"mcpServers":{}}',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execWsl,
  })
  assert.equal(created.dir, '/home/user/.cache/ds-bot-wsl/dsb-wsl-0123456789abcdef')
  assert.equal(created.file, '/home/user/.cache/ds-bot-wsl/dsb-wsl-0123456789abcdef/mcp.json')
  // Secret file content is passed through stdin, never argv.
  assert.equal(Buffer.from(calls[0].stdinData).toString('utf8'), '{"mcpServers":{}}')
  assert.equal(calls[0].args.some(a => a.includes('mcpServers')), false)

  // removeWslPrivateDir refuses arbitrary non-dsb-wsl directories.
  const beforeCalls = calls.length
  await removeWslPrivateDir('Ubuntu', '/home/user', { wslExe: 'C:\\Windows\\System32\\wsl.exe', execWsl })
  await removeWslPrivateDir('Ubuntu', '/home/user/../dsb-wsl-0123456789abcdef', { wslExe: 'C:\\Windows\\System32\\wsl.exe', execWsl })
  assert.equal(calls.length, beforeCalls)

  await removeWslPrivateDir('Ubuntu', created.dir, { wslExe: 'C:\\Windows\\System32\\wsl.exe', execWsl })
  assert.equal(calls.length, beforeCalls + 1)

  const desc = await buildWslMcpStdioDescriptor('Ubuntu', { url: 'http://127.0.0.1:4321/mcp', token: 'tok' }, {
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    bridgePath: 'H:\\app\\mcp-stdio.js',
    mapToGuest: async () => '/mnt/c/Program Files/nodejs/node.exe',
  })
  assert.equal(desc.env.WSLENV, EXPECTED_WSLENV)
  assert.deepEqual(desc.args, ['H:\\app\\mcp-stdio.js'])
  const wslEnvEntries = new Set(desc.env.WSLENV.split(':'))
  for (const entry of desc.envArray) {
    if (entry.name === 'WSLENV') continue
    assert.equal(wslEnvEntries.has(`${entry.name}/w`), true, `WSLENV forwards ${entry.name}/w`)
  }
})

test('Claude protocol fixture validates version, auth, --add-dir, --mcp-config, long system prompt file, and stream-json turn', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-wsl-claude-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const ver = await runNodeFixture('fake-claude.mjs', ['--version'])
  assert.equal(ver.code, 0)
  assert.match(ver.stdout, /2\.1\.10/)

  const authOk = await runNodeFixture('fake-claude.mjs', ['auth', 'status'], { env: { ...process.env, FAKE_CLAUDE_AUTH: 'signed-in' } })
  assert.equal(authOk.code, 0)
  const authOut = await runNodeFixture('fake-claude.mjs', ['auth', 'status'], { env: { ...process.env, FAKE_CLAUDE_AUTH: 'signed-out' } })
  assert.equal(authOut.code, 1)

  const mcpFile = join(dir, 'mcp.json')
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { dsbot: { command: '/mnt/c/node.exe', args: ['C:\\mcp-stdio.js'] } } }))
  const sysFile = join(dir, 'system.txt')
  writeFileSync(sysFile, 'A'.repeat(4096))

  const child = spawn(process.execPath, [
    join(FIXTURES, 'fake-claude.mjs'),
    '--add-dir', '/home/user/extra one',
    '--mcp-config', mcpFile,
    '--append-system-prompt-file', sysFile,
  ], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })

  const reader = readJsonLines(child.stdout)
  child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`)
  const initEvt = await reader.next()
  const assistantEvt = await reader.next()
  const resultEvt = await reader.next()
  assert.equal(initEvt.type, 'system')
  assert.equal(assistantEvt.type, 'assistant')
  const payload = JSON.parse(resultEvt.result)
  assert.deepEqual(payload.addDirs, ['/home/user/extra one'])
  assert.equal(payload.hasMcpConfig, true)
  assert.deepEqual(payload.mcpServers, ['dsbot'])
  assert.equal(payload.systemPromptLen, 4096)
  child.stdin.end()
  reader.close()
})

test('Codex protocol fixture validates initialize, model/list, thread start/resume/fork, turn/start, and turn/interrupt', async (t) => {
  const child = spawn(process.execPath, [join(FIXTURES, 'fake-codex.mjs')], {
    shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  const reader = readJsonLines(child.stdout)
  const rpc = async (id, method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    while (true) {
      const msg = await reader.next()
      if (msg.id === id) return msg.result
    }
  }

  const init = await rpc(1, 'initialize', {})
  assert.equal(init.serverInfo.name, 'fake-codex')
  const models = await rpc(2, 'model/list', {})
  assert.equal(models.data[0].id, 'gpt-5.4')
  const started = await rpc(3, 'thread/start', { cwd: '/home/user/proj', config: { mcp_servers: { dsbot: { command: '/mnt/c/node.exe' } } } })
  assert.equal(started.thread.cwd, '/home/user/proj')
  const resumed = await rpc(4, 'thread/resume', { threadId: started.thread.id, cwd: '/home/user/proj' })
  assert.equal(resumed.thread.id, started.thread.id)
  const forked = await rpc(5, 'thread/fork', { cwd: '/home/user/proj' })
  assert.notEqual(forked.thread.id, started.thread.id)

  // turn/start emits threadId-scoped turn/started, item/agentMessage/delta, item/completed (agentMessage), and turn/completed.
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'turn/start', params: { threadId: started.thread.id, cwd: '/home/user/proj' } })}\n`)
  const turnEvents = []
  while (turnEvents.length < 5) {
    turnEvents.push(await reader.next())
  }
  const completedItem = turnEvents.find(e => e.method === 'item/completed')
  assert.ok(completedItem, 'fake-codex emits item/completed for CodexEngine.onNotice')
  assert.equal(completedItem.params.threadId, started.thread.id)
  assert.equal(completedItem.params.item.type, 'agentMessage')
  assert.equal(JSON.parse(completedItem.params.item.text).hasMcp, true)
  const turnDone = turnEvents.find(e => e.method === 'turn/completed')
  assert.equal(turnDone.params.threadId, started.thread.id)

  const interrupted = await rpc(7, 'turn/interrupt', { turnId: 'turn-1' })
  assert.equal(interrupted.ok, true)

  child.stdin.end()
  reader.close()
})

test('ACP protocol fixture validates initialize, session/new, session/load, session/prompt, and session/cancel', async (t) => {
  const child = spawn(process.execPath, [join(FIXTURES, 'fake-acp.mjs')], {
    shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  const reader = readJsonLines(child.stdout)
  const send = obj => child.stdin.write(`${JSON.stringify(obj)}\n`)

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  const init = await reader.next()
  assert.equal(init.result.agentCapabilities.mcpCapabilities.stdio, true)

  send({
    jsonrpc: '2.0', id: 2, method: 'session/new',
    params: { cwd: '/home/user/space dir', mcpServers: [{ name: 'dsbot', command: '/mnt/c/node.exe', args: ['C:\\mcp-stdio.js'] }] },
  })
  const created = await reader.next()
  const sessionId = created.result.sessionId
  assert.ok(sessionId)
  assert.equal(created.result.models.availableModels.length, 2)

  send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'pwd' }] } })
  const update = await reader.next()
  const done = await reader.next()
  assert.equal(done.result.stopReason, 'end_turn')
  const info = JSON.parse(update.params.update.content.text)
  assert.equal(info.cwd, '/home/user/space dir')
  assert.equal(info.mcpCount, 1)
  assert.deepEqual(info.mcpNames, ['dsbot'])

  send({ jsonrpc: '2.0', id: 4, method: 'session/cancel', params: { sessionId } })
  const cancelled = await reader.next()
  assert.equal(cancelled.id, 4)

  child.stdin.end()
  reader.close()
})

test('special characters in argv arrive verbatim with shell:false and cleanEnv strips host DS_BOT/DSH/NODE_OPTIONS secrets', async () => {
  const tricky = ['hello world', '"quoted"', "single'quote", 'a&b|c', '$(whoami)', '中文 路径']
  const res = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...tricky], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', c => { out += c })
    child.on('error', reject)
    child.on('close', code => resolve({ code, out }))
  })
  assert.equal(res.code, 0)
  assert.deepEqual(JSON.parse(res.out), tricky)

  assert.equal(isDroppedEnvKey('DS_BOT_WORKSPACE'), true)
  assert.equal(isDroppedEnvKey('DSH_SECRET_OPENAI'), true)
  const sanitizedHost = wslHostEnv({
    SystemRoot: 'C:\\Windows',
    NODE_OPTIONS: '--require /evil.js',
    DS_BOT_WORKSPACE: 'H:\\secret',
    DSH_SECRET_OPENAI: 'sk-secret',
  })
  assert.equal(sanitizedHost.NODE_OPTIONS, undefined)
  assert.equal(sanitizedHost.DS_BOT_WORKSPACE, undefined)
  assert.equal(sanitizedHost.DSH_SECRET_OPENAI, undefined)
  assert.deepEqual(sanitizeWslGuestEnv({ NODE_OPTIONS: '--require /evil.js', SAFE_TEST_VAR: '1' }), ['SAFE_TEST_VAR=1'])
  const sanitized = cleanEnv({ SAFE_TEST_VAR: '1' })
  assert.equal(sanitized.SAFE_TEST_VAR, '1')
})

test('spawnWslAgent + terminateWslChild use POSIX dash-safe scripts (no unbraced $10+ or kill --) and escalate TERM to KILL', async () => {
  const spawnCalls = []
  const terminateCalls = []
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 42424,
    exitCode: null,
    signalCode: null,
    stdin: { destroyed: false, writableEnded: false, ended: false, end() { this.ended = true; this.writableEnded = true } },
    kill() {},
  })
  const spawnCommand = (exe, args, opts) => {
    spawnCalls.push({ exe, args, opts })
    return fakeChild
  }
  const execWsl = async (_exe, args) => {
    terminateCalls.push(args)
    return { ok: true, stdout: Buffer.from('SIGNALED\n'), stderr: Buffer.alloc(0) }
  }

  const child = spawnWslAgent({
    distribution: 'Ubuntu',
    executable: '/home/user/.local/bin/opencode',
    args: ['acp'],
    guestCwd: '/home/user/proj',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    spawnCommand,
    execWsl,
  })
  assert.equal(child, fakeChild)
  assert.equal(spawnCalls[0].opts.shell, false)
  const launchScriptIdx = spawnCalls[0].args.indexOf('-c')
  assert.ok(launchScriptIdx > 0)
  const launchScript = spawnCalls[0].args[launchScriptIdx + 1]
  assert.equal(/\$[1-9][0-9]\b/.test(launchScript), false, 'launch wrapper must not use unbraced $10+ in POSIX dash')

  const started = terminateWslChild(child, { forceKillAfterMs: 0 })
  assert.equal(started, true)
  await waitForWslTeardown(child)

  assert.equal(fakeChild.stdin.ended, true)
  assert.equal(terminateCalls.length, 2, 'sends TERM then escalates to KILL + cleanup')
  const [termArgs, killArgs] = terminateCalls
  const termScript = termArgs[termArgs.indexOf('-c') + 1]
  assert.equal(/\$[1-9][0-9]\b/.test(termScript), false, 'terminate script must not use unbraced $10+ (e.g. $20) in POSIX dash')
  assert.equal(/\bkill\b[^\n;]*\s--(?:\s|$)/.test(termScript), false, 'terminate script must not pass -- to dash built-in kill')
  assert.deepEqual(termArgs.slice(-2), ['TERM', '0'])
  assert.deepEqual(killArgs.slice(-2), ['KILL', '1'])
})

test('terminateWslChild and removeWslPrivateDir never invoke wsl.exe when distribution is stopped, and scripts enforce owner/non-symlink base_dir without silent chmod', async () => {
  let execCalls = 0
  const execWsl = async () => {
    execCalls += 1
    return { ok: true, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
  }
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 51515,
    exitCode: null,
    signalCode: null,
    stdin: { destroyed: false, writableEnded: false, end() { this.writableEnded = true } },
    kill() {},
  })

  const child = spawnWslAgent({
    distribution: 'Ubuntu-Recovery',
    executable: '/home/user/.local/bin/opencode',
    args: ['acp'],
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    spawnCommand: () => fakeChild,
    execWsl,
    isDistroRunning: async () => false,
  })
  terminateWslChild(child, { forceKillAfterMs: 0, isDistroRunning: async () => false })
  await waitForWslTeardown(child)
  assert.equal(execCalls, 0, 'terminateWslChild must not call execWsl on stopped distro')

  await removeWslPrivateDir('Ubuntu-Recovery', '/home/user/.cache/ds-bot-wsl/dsb-wsl-0123456789abcdef', {
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execWsl,
    isDistroRunning: async () => false,
  })
  assert.equal(execCalls, 0, 'removeWslPrivateDir must not call execWsl on stopped distro')

  // Capture WSL_WRITE_PRIVATE_FILE_SCRIPT via mock execWsl.
  let writeScript = ''
  await writeWslPrivateFile('Ubuntu', {
    filename: 'mcp.json',
    content: '{}',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execWsl: async (_exe, args) => {
      writeScript = args[args.indexOf('-c') + 1]
      return { ok: true, stdout: Buffer.from('/home/user/.cache/ds-bot-wsl/dsb-wsl-0123456789abcdef\0/home/user/.cache/ds-bot-wsl/dsb-wsl-0123456789abcdef/mcp.json\0'), stderr: Buffer.alloc(0) }
    },
  })

  for (const [label, script] of [
    ['WSL_LAUNCH_WRAPPER', WSL_LAUNCH_WRAPPER],
    ['WSL_WRITE_PRIVATE_FILE_SCRIPT', writeScript],
  ]) {
    assert.match(script, /\[ ! -L "\$base_dir" \]|\[ -L "\$base_dir" \]/, `${label} checks non-symlink base_dir`)
    assert.match(script, /\[ -O "\$base_dir" \]|\[ ! -O "\$base_dir" \]/, `${label} checks owner on base_dir`)
    assert.equal(/chmod\s+[0-7]{3,4}[^;\n{]*\|\|\s*true/.test(script), false, `${label} never ignores chmod failures`)
  }
  assert.ok(WSL_TERMINATE_SCRIPT.includes('[ ! -L "/tmp/ds-bot-wsl-$uid" ]') && WSL_TERMINATE_SCRIPT.includes('[ -O "/tmp/ds-bot-wsl-$uid" ]'))
  assert.ok(WSL_TERMINATE_SCRIPT.includes('[ ! -L "$HOME/.cache/ds-bot-wsl" ]') && WSL_TERMINATE_SCRIPT.includes('[ -O "$HOME/.cache/ds-bot-wsl" ]'))
  assert.ok(WSL_TERMINATE_SCRIPT.includes('[ -L "$meta" ]') && WSL_TERMINATE_SCRIPT.includes('[ ! -O "$meta" ]'))
})

test('ClaudeSession.start aborts cleanly when killed during async WSL setup steps without spawning or leaking temp dirs', async () => {
  for (const pauseStage of ['writePrivateFile', 'buildMcpStdio', 'toGuestPath']) {
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    let spawnCount = 0
    const removedDirs = []
    let dirSeq = 0

    const engine = new ClaudeEngine(UBUNTU_CLAUDE_ROUTE, engineOf(UBUNTU_CLAUDE_ROUTE), {
      wslRuntime: {
        ensureLaunch: async () => ({ path: '/home/user/.local/bin/claude', safePath: '/usr/bin:/bin', home: '/home/user' }),
        writePrivateFile: async (_distro, { filename }) => {
          const dir = `/home/user/.cache/ds-bot-wsl/dsb-wsl-0123456789abcd0${++dirSeq}`
          if (pauseStage === 'writePrivateFile') {
            entered.resolve()
            await gate.promise
          }
          return { dir, file: `${dir}/${filename}` }
        },
        buildMcpStdio: async () => {
          if (pauseStage === 'buildMcpStdio') {
            entered.resolve()
            await gate.promise
          }
          return { command: '/mnt/c/node.exe', args: ['C:\\mcp-stdio.js'], env: { WSLENV: EXPECTED_WSLENV } }
        },
        toGuestPath: async () => {
          if (pauseStage === 'toGuestPath') {
            entered.resolve()
            await gate.promise
          }
          return '/mnt/h/project'
        },
        removePrivateDir: async (_distro, dir) => { removedDirs.push(dir) },
        spawnAgent: () => {
          spawnCount += 1
          throw new Error('spawnAgent must not be called after kill')
        },
      },
    })
    engine.systemFileThreshold = 10

    const starting = engine.open('s1', {
      cwd: 'H:\\project',
      system: 'X'.repeat(64),
      mcp: { url: 'http://127.0.0.1:12345/mcp', token: 'a'.repeat(64) },
    })
    const session = engine.sessions.get('s1')
    assert.ok(session)
    await entered.promise
    session.kill()
    gate.resolve()

    await assert.rejects(
      () => starting,
      err => err.code === 'LOCAL_AGENT_EXIT',
      `kill during ${pauseStage} rejects with LOCAL_AGENT_EXIT`,
    )
    assert.equal(spawnCount, 0, `no spawnAgent after kill during ${pauseStage}`)
    assert.ok(removedDirs.length >= 1, `temp dirs cleaned after kill during ${pauseStage}`)
  }
})

test('ClaudeSession cwdEpoch prevents stale async system/init toHostPath from overwriting cwd cleared by Bash tool_use', async (t) => {
  const mapGate = Promise.withResolvers()
  const engine = new ClaudeEngine(UBUNTU_CLAUDE_ROUTE, engineOf(UBUNTU_CLAUDE_ROUTE), {
    wslRuntime: {
      ensureLaunch: async () => ({ path: '/home/user/.local/bin/claude', safePath: '/usr/bin:/bin', home: '/home/user' }),
      toGuestPath: async () => '/mnt/h/initial',
      toHostPath: async () => mapGate.promise,
      spawnAgent: () => {
        const fakeChild = Object.assign(new EventEmitter(), {
          pid: 12345,
          stdin: Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, write() {}, end() {} }),
          stdout: Object.assign(new EventEmitter(), { setEncoding() {} }),
          stderr: Object.assign(new EventEmitter(), { setEncoding() {} }),
          kill() {},
        })
        queueMicrotask(() => fakeChild.emit('spawn'))
        return fakeChild
      },
    },
  })
  const session = await engine.open('s-cwd', { cwd: 'H:\\initial' })
  t.after(() => session.kill())
  session.setCwd('H:\\initial')

  // system/init triggers async toHostPath mapping.
  session.onLine(JSON.stringify({
    type: 'system',
    subtype: 'init',
    session_id: 'cli-sess-1',
    cwd: '/home/user/stale',
    model: 'claude-sonnet-4-5',
  }))

  // A shell tool_use runs before toHostPath resolves, invalidating cwd via setCwd(undefined).
  session.onLine(JSON.stringify({
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'cd /tmp' } }],
    },
  }))
  assert.equal(session.cwd, undefined)

  // Stale init mapping resolves late and must NOT overwrite session.cwd.
  mapGate.resolve('\\\\wsl.localhost\\Ubuntu\\home\\user\\stale')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(session.cwd, undefined)
})

test('CodexEngine.fork on WSL returns undefined with zero ensure/spawn calls and zero unhandled rejections when aborted during async WSL setup', async (t) => {
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  for (const abortStage of ['toGuestPath', 'buildMcpStdio', 'ensure']) {
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    let ensureCalls = 0
    const engine = new CodexEngine(UBUNTU_CODEX_ROUTE, engineOf(UBUNTU_CODEX_ROUTE), {
      wslRuntime: {
        toGuestPath: async () => {
          if (abortStage === 'toGuestPath') {
            entered.resolve()
            await gate.promise
          }
          return '/mnt/h/project'
        },
        buildMcpStdio: async () => {
          if (abortStage === 'buildMcpStdio') {
            entered.resolve()
            await gate.promise
          }
          return { command: '/mnt/c/node.exe', args: ['C:\\mcp-stdio.js', '--no-notification-stream'], env: { WSLENV: EXPECTED_WSLENV } }
        },
      },
    })
    engine.ensure = () => {
      ensureCalls += 1
      if (abortStage === 'ensure') {
        entered.resolve()
        return gate.promise.then(() => { throw new Error('late ensure failure') })
      }
      throw new Error('ensure must not be called when aborted earlier')
    }

    const ac = new AbortController()
    const forking = engine.fork('thread-parent', 'child-dsh', {
      cwd: 'H:\\project',
      mcp: { url: 'http://127.0.0.1:4321/mcp', token: 'b'.repeat(64) },
      signal: ac.signal,
    })
    await entered.promise
    ac.abort(new Error('cancelled'))
    gate.resolve()
    const result = await forking
    assert.equal(result, undefined, `fork returns undefined on abort during ${abortStage}`)
    if (abortStage !== 'ensure') {
      assert.equal(ensureCalls, 0, `ensure not called when aborted during ${abortStage}`)
    }
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(unhandled, [], 'zero unhandled rejections across fork abort scenarios')
})

test('WSL_LAUNCH_WRAPPER keeps run_dir/meta when grandchildren remain alive in the process group', () => {
  assert.match(WSL_LAUNCH_WRAPPER, /kill -0 "-\$w_pgid"[\s\S]*?clean_run_dir=0/u, 'disables cleanup when PGID still has live members')
  assert.match(WSL_LAUNCH_WRAPPER, /if \[ "\$clean_run_dir" -eq 1 \]; then[\s\S]*?rm -rf -- "\$run_dir"/u, 'removes run_dir only when clean_run_dir=1')
})

test('AcpEngine WSL newSession/loadSession propagate host-side buildMcp LOCAL_AGENT_ERROR without caching caps.mcpMode = none', async () => {
  let peerRequests = 0
  const peer = {
    closeError: undefined,
    request: async () => {
      peerRequests += 1
      return { sessionId: 'should-not-run' }
    },
  }
  const mcp = { url: 'http://127.0.0.1:4321/mcp', token: 'c'.repeat(64) }
  const engine = new AcpEngine(UBUNTU_OPENCODE_ROUTE, engineOf(UBUNTU_OPENCODE_ROUTE), {
    wslRuntime: {
      toGuestPath: async () => '/mnt/h/project',
      buildMcpStdio: async () => {
        throw Object.assign(new Error('WSL interop MCP bridge failed'), { code: 'LOCAL_AGENT_ERROR' })
      },
    },
  })

  await assert.rejects(
    () => engine.newSession(peer, { cwd: 'H:\\project', mcp }),
    err => err.code === 'LOCAL_AGENT_ERROR',
  )
  assert.notEqual(engine.caps.mcpMode, 'none', 'newSession must not cache mcpMode=none on host bridge failure')

  await assert.rejects(
    () => engine.loadSession(peer, { cwd: 'H:\\project', mcp, resumeId: 'prev-1' }),
    err => err.code === 'LOCAL_AGENT_ERROR',
  )
  assert.notEqual(engine.caps.mcpMode, 'none', 'loadSession must not cache mcpMode=none on host bridge failure')
  assert.equal(peerRequests, 0, 'peer.request is never called when host MCP bridge build fails')
})

test('LocalAgentAdapter.openCwdFor falls back to live.cwd for non-WSL errors while rethrowing WSL cwd errors', async () => {
  const nonWslAdapter = new LocalAgentAdapter({
    specOf: () => undefined,
    cwdFor: async () => { throw new Error('Worker folder is unavailable') },
  })
  const fallback = await nonWslAdapter.openCwdFor({ cwd: 'H:\\fallback' }, 's1')
  assert.equal(fallback, 'H:\\fallback')

  const wslAdapter = new LocalAgentAdapter({
    specOf: () => undefined,
    cwdFor: async () => {
      throw Object.assign(new Error('WSL distribution "Ubuntu" is not running'), {
        code: 'LOCAL_AGENT_MISSING',
        wslCwdError: true,
      })
    },
  })
  await assert.rejects(
    () => wslAdapter.openCwdFor({ cwd: '\\\\wsl.localhost\\Ubuntu\\home\\user' }, 's2'),
    err => err.wslCwdError === true && err.code === 'LOCAL_AGENT_MISSING',
  )
})

test('ClaudeEngine.close awaits async WSL removePrivateDir triggered by ClaudeSession.cleanupSystemFile', async () => {
  const removeStarted = Promise.withResolvers()
  const removeGate = Promise.withResolvers()
  const removed = []

  const engine = new ClaudeEngine(UBUNTU_CLAUDE_ROUTE, engineOf(UBUNTU_CLAUDE_ROUTE), {
    wslRuntime: {
      ensureLaunch: async () => ({ path: '/home/user/.local/bin/claude', safePath: '/usr/bin:/bin', home: '/home/user' }),
      writePrivateFile: async (_distro, { filename }) => ({
        dir: '/home/user/.cache/ds-bot-wsl/dsb-wsl-0123456789abcdef',
        file: `/home/user/.cache/ds-bot-wsl/dsb-wsl-0123456789abcdef/${filename}`,
      }),
      toGuestPath: async () => '/mnt/h/project',
      removePrivateDir: async (_distro, dir) => {
        removed.push(dir)
        removeStarted.resolve()
        await removeGate.promise
      },
      spawnAgent: () => {
        const fakeChild = Object.assign(new EventEmitter(), {
          pid: 22334,
          stdin: Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, write() {}, end() {} }),
          stdout: Object.assign(new EventEmitter(), { setEncoding() {} }),
          stderr: Object.assign(new EventEmitter(), { setEncoding() {} }),
          kill() {},
        })
        queueMicrotask(() => fakeChild.emit('spawn'))
        return fakeChild
      },
    },
  })
  engine.systemFileThreshold = 10

  await engine.open('s-cleanup', { cwd: 'H:\\project', system: 'Y'.repeat(64) })

  let closeSettled = false
  const closing = engine.close().then(() => { closeSettled = true })
  await removeStarted.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closeSettled, false, 'ClaudeEngine.close must wait until WSL removePrivateDir resolves')

  removeGate.resolve()
  await closing
  assert.equal(closeSettled, true)
  assert.deepEqual(removed, ['/home/user/.cache/ds-bot-wsl/dsb-wsl-0123456789abcdef'])
})

test('WSL launch/terminate scripts guard against cross-boot PGID reuse and removeWslPrivateDir retries skipped cleanups when distro returns', async () => {
  assert.ok(WSL_LAUNCH_WRAPPER.includes('/proc/sys/kernel/random/boot_id'), 'launch wrapper records kernel boot_id')
  assert.ok(WSL_TERMINATE_SCRIPT.includes('/proc/sys/kernel/random/boot_id'), 'terminate script compares kernel boot_id')
  assert.ok(WSL_TERMINATE_SCRIPT.includes('"$rec_boot_id" != "$cur_boot_id"'), 'terminate script refuses to signal across WSL reboots')

  const staleDir = '/home/user/.cache/ds-bot-wsl/dsb-wsl-fedcba9876543210fedcba98'
  const freshDir = '/home/user/.cache/ds-bot-wsl/dsb-wsl-111122223333444455556666'
  let running = false
  const calls = []
  const execWsl = async (_exe, args) => {
    calls.push(args)
    return { ok: true, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
  }
  await removeWslPrivateDir('UbuntuRetryTest', staleDir, {
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    isDistroRunning: async () => running,
    execWsl,
  })
  assert.equal(calls.length, 0, 'skipped while distro is stopped')

  running = true
  await removeWslPrivateDir('UbuntuRetryTest', freshDir, {
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    isDistroRunning: async () => running,
    execWsl,
  })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes(staleDir), 'previously skipped private dir is drained on next running cleanup')
  assert.ok(calls[0].includes(freshDir))
})
