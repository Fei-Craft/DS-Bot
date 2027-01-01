import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const DS_BOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const BENCH_SCRIPT = join(DS_BOT_DIR, 'dev', 'bench-overall.mjs')

function runBenchSync(extraArgs, env = process.env) {
  const { NODE_TEST_CONTEXT: _ntc, ...cleanEnv } = env
  try {
    const stdout = execFileSync(process.execPath, [
      '--import', './test/harness-resolve.mjs',
      BENCH_SCRIPT,
      ...extraArgs,
    ], { cwd: DS_BOT_DIR, env: cleanEnv, encoding: 'utf8', stdio: 'pipe' })
    return { status: 0, stdout }
  } catch (err) {
    return { status: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') }
  }
}

test('bench-overall.mjs runs offline JSON mode cleanly and validates CLI flags', () => {
  const res = runBenchSync([
    '--only', 'secrets/stream-chunks,memory/rank-500,mentions/historical-500,roster/index-deepEqual',
    '--runs', '2',
    '--warmups', '1',
    '--json',
  ])
  assert.equal(res.status, 0, res.stderr)
  const report = JSON.parse(res.stdout)
  assert.equal(report.mode, 'offline')
  assert.ok(report.results.length >= 4)
  for (const r of report.results) {
    assert.equal(r.status, 'ok', `${r.id} should pass`)
    assert.ok(typeof r.medianMs === 'number' && r.medianMs >= 0, `${r.id} medianMs`)
  }

  assert.equal(runBenchSync([
    '--real-model', '--base-url', 'https://example.invalid/v1',
    '--model', 'test-model', '--key-env', 'DSB_MISSING_BENCH_KEY_XYZ',
  ]).status, 2)

  assert.equal(runBenchSync([
    '--real-model', '--base-url', 'https://example.invalid/v1',
    '--model', 'test-model', '--key-env', 'DSB_TEST_API_KEY', '--api', 'invalid',
  ], { ...process.env, DSB_TEST_API_KEY: 'placeholder' }).status, 2)

  assert.equal(runBenchSync(['--only', 'roster/index-deepEqual', '--warmups', 'abc']).status, 2)
  assert.equal(runBenchSync(['--only', 'roster/index-deepEqual', '--max-tokens', '0']).status, 2)
  assert.equal(runBenchSync([
    '--only', 'roster/index-deepEqual', '--runs', '1', '--warmups', '0',
    '--baseline', '/nonexistent-dsb-bench-baseline.json',
  ]).status, 2)
})

test('bench-overall.mjs --api messages avoids /v1/v1, omits thinking, supports cache_control, and computes total prompt denominator', async (t) => {
  const seen = []
  let reqNum = 0
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      reqNum += 1
      seen.push({ url: req.url, body: JSON.parse(raw) })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const isWarmSide = reqNum === 2
      const startUsage = isWarmSide
        ? { input_tokens: 200, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 }
        : { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
      const reply = reqNum <= 2 ? 'WAL allows concurrent readers.' : '{"action":"compact","reason":"midway"}'
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: startUsage } })}\n\n`)
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: reply } })}\n\n`)
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 10 } })}\n\n`)
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()

  const { stdout } = await execFileAsync(process.execPath, [
    '--import', './test/harness-resolve.mjs',
    BENCH_SCRIPT,
    '--real-model',
    '--api', 'messages',
    '--anthropic-cache-control',
    '--base-url', `http://127.0.0.1:${port}/v1`,
    '--model', 'mock-claude',
    '--key-env', 'DSB_MOCK_ANTHROPIC_KEY',
    '--runs', '2',
    '--json',
  ], {
    cwd: DS_BOT_DIR,
    env: { ...process.env, DSB_MOCK_ANTHROPIC_KEY: 'placeholder' },
  })
  const report = JSON.parse(stdout)
  assert.ok(seen.length >= 4)
  for (const r of seen) {
    assert.equal(r.url, '/v1/messages')
    assert.equal('thinking' in r.body, false)
    assert.equal(Array.isArray(r.body.system), true)
    assert.deepEqual(r.body.system[0].cache_control, { type: 'ephemeral' })
  }
  const side = report.results.find(r => r.id === 'real/side-chat-prefix')
  assert.equal(side.warmCacheHitRatio, 0.8)
})

test('bench-overall.mjs fails loudly on mid-stream SSE error events', async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: error\ndata: {"type":"error","error":{"message":"overloaded"}}\n\n')
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()

  await assert.rejects(
    execFileAsync(process.execPath, [
      '--import', './test/harness-resolve.mjs',
      BENCH_SCRIPT,
      '--real-model',
      '--api', 'messages',
      '--base-url', `http://127.0.0.1:${port}/v1`,
      '--model', 'mock-claude',
      '--key-env', 'DSB_MOCK_ANTHROPIC_KEY',
      '--runs', '1',
      '--json',
    ], {
      cwd: DS_BOT_DIR,
      env: { ...process.env, DSB_MOCK_ANTHROPIC_KEY: 'placeholder' },
    }),
    err => /overloaded|SSE error/i.test(String(err.stderr ?? '')),
  )
})
