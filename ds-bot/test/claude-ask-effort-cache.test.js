import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'

function makeClaudeAdapter({ claude, claudeArgs = [] } = {}) {
  return new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new ClaudeEngine(
      route,
      { ...spec, command: process.execPath, args: [claude, ...claudeArgs] },
      { findExecutable: path => path },
    ),
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => mkdtempSync(join(tmpdir(), 'dsb-cwd-')),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
}

// A fake Claude Code whose first run rejects `--effort` like an older build
// (stderr line, exit 1 before `system/init`); later runs behave like the current
// CLI.
const FIXTURE = `
import { readFileSync, writeFileSync } from 'node:fs'
const [stateFile] = process.argv.slice(2, 3)
let run = 0
try { run = Number(readFileSync(stateFile, 'utf8')) } catch {}
run += 1
writeFileSync(stateFile, String(run))
if (run === 1 && process.argv.includes('--effort')) {
  process.stderr.write('error: unknown option --effort\\n')
  process.exit(1)
}
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let inited = false
let rest = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  rest += chunk
  let at
  while ((at = rest.indexOf('\\n')) !== -1) {
    const line = rest.slice(0, at).trim(); rest = rest.slice(at + 1)
    if (line === '') continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.type !== 'user') continue
    if (!inited) { inited = true; send({ type: 'system', subtype: 'init', session_id: 'claude-ask-1' }) }
    const text = (message.message?.content ?? []).map(block => block.text ?? '').join('\\n')
    send({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok: ' + text.slice(0, 60) }] } })
    send({ type: 'result', subtype: 'success', session_id: 'claude-ask-1', result: 'ok', usage: { input_tokens: 3, output_tokens: 1 } })
  }
})
`

test('claude: a side session (ask) that refuses --effort drops the probe cache', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-ask-effort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fixture = join(dir, 'fake-claude-no-effort.mjs')
  writeFileSync(fixture, FIXTURE)
  const adapter = makeClaudeAdapter({ claude: fixture, claudeArgs: [join(dir, 'state')] })
  t.after(() => adapter.dispose())

  // Seed the probe cache the way a normal listModels() would: a model that
  // advertises a 'max' level.
  adapter.modelCache.set('local-claude-code', [
    { id: 'claude-sonnet', name: 'Sonnet', reasoning: { efforts: [{ id: 'max', name: 'max' }] } },
  ])

  const reply = await adapter.ask('s-ask-effort', {
    system: 'Be brief',
    prompt: 'hello',
    route: 'local-claude-code',
    model: 'claude-sonnet',
    reasoningEffort: 'max',
    signal: AbortSignal.timeout(10_000),
  })
  assert.equal(reply, 'ok: hello')
  assert.equal(adapter.engines.get('local-claude-code').noEffort, true, 'the refused flag is remembered on the engine')
  assert.equal(adapter.modelCache.has('local-claude-code'), false, 'the stale probe cache is dropped so the menu stops offering the level')
})
