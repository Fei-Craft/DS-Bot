import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildFullSkillCatalogText, buildSkillCatalogDiffText } from '../src/host/skill-catalog-diff.js'

const MOCK = fileURLToPath(new URL('../dev/mock-llm.mjs', import.meta.url))

// One Anthropic-shaped request, its SSE reply folded into { text, tools }.
async function call(url, messages, names = ['list_bots']) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mock', stream: true, tools: names.map(name => ({ name })), messages }),
  })
  assert.equal(res.status, 200)
  const events = (await res.text()).split('\n\n')
    .map(chunk => /^data: (.+)$/m.exec(chunk)?.[1]).filter(Boolean).map(line => JSON.parse(line))
  let text = ''
  const tools = []
  for (const event of events) {
    if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') tools.push({ id: event.content_block.id, name: event.content_block.name, json: '' })
    if (event.type === 'content_block_delta' && event.delta.type === 'input_json_delta') tools.at(-1).json += event.delta.partial_json
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') text += event.delta.text
  }
  return { text, tools: tools.map(({ json, ...used }) => ({ ...used, input: JSON.parse(json || '{}') })) }
}

// Append the reply and its tool results, as the next model request would carry them.
function fold(messages, out) {
  messages.push(
    { role: 'assistant', content: [...(out.text ? [{ type: 'text', text: out.text }] : []), ...out.tools.map(used => ({ type: 'tool_use', id: used.id, name: used.name, input: {} }))] },
    { role: 'user', content: out.tools.map(used => ({ type: 'tool_result', tool_use_id: used.id, content: '[]' })) },
  )
}

async function startMock(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-mock-'))
  const mock = spawn(process.execPath, [MOCK], {
    env: { ...process.env, MOCK_PORT: '0', MOCK_LOG: join(home, 'mock.jsonl'), MOCK_DELAY_MS: '5', MOCK_JITTER_MS: '0' },
  })
  t.after(() => { mock.kill(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  // MOCK_PORT=0 lets the kernel pick a free port; the mock prints the real one.
  return new Promise((resolve, reject) => {
    mock.stdout.on('data', chunk => {
      const found = /127\.0\.0\.1:(\d+)\/v1/.exec(String(chunk))
      if (found !== null) resolve(`http://127.0.0.1:${found[1]}/v1/messages`)
    })
    mock.once('exit', code => reject(new Error(`mock-llm exited ${code}`)))
  })
}

test('code-mode smoke calls run_code only when offered and reports its result', async t => {
  const url = await startMock(t)
  const messages = [{ role: 'user', content: '代码模式烟测' }]
  const off = await call(url, messages)
  assert.equal(off.text, 'Code-mode is off.')
  assert.deepEqual(off.tools, [])
  const on = await call(url, messages, ['read', 'bash', 'run_code'])
  assert.deepEqual(on.tools.map(tool => tool.name), ['run_code'])
  fold(messages, on)
  messages.at(-1).content[0].content = 'CODE_MODE_OK'
  assert.equal((await call(url, messages, ['run_code'])).text, 'Code-mode ok: CODE_MODE_OK')
  messages.at(-1).content[0].is_error = true
  assert.equal((await call(url, messages, ['run_code'])).text, 'Code-mode failed: CODE_MODE_OK')
})

test('a tool that Code Mode keeps for scripts is called in one, and its result read as usual', async t => {
  const { renderScriptSdk } = await import('../src/host/code-mode/sdk-gen.js')
  const url = await startMock(t)
  const parameters = { type: 'object', properties: { query: { type: 'string' } } }
  const sdk = renderScriptSdk([{ name: 'bot_recall', description: 'Search the memory.', parameters }], { mode: 'layered', includeGuidance: true })
  const messages = [{ role: 'system', content: sdk }, { role: 'user', content: '回忆 out' }]
  // Offered directly, it is called directly.
  assert.deepEqual((await call(url, messages, ['bot_recall', 'run_code'])).tools.map(used => used.name), ['bot_recall'])
  const out = await call(url, messages, ['run_code'])
  assert.deepEqual(out.tools.map(used => used.name), ['run_code'])
  const code = out.tools[0].input.code
  assert.equal(code, 'return await tools.bot_recall({"query":"out"})')
  messages.push(
    { role: 'assistant', content: [{ type: 'tool_use', id: out.tools[0].id, name: 'run_code', input: { code } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: out.tools[0].id, content: 'Ship on Friday\n[Script completed · 0.1 s · 1 call · no log]' }] },
  )
  assert.equal((await call(url, messages, ['run_code'])).text, '记忆里有：\nShip on Friday')
})

// "长任务 N [K]" adds about K×1000 characters per step, defaulting to 4. A missing K once
// parsed as NaN, so every step after the opener silently sent no text block.
test('长任务 writes text on every step when the step size is left out', async (t) => {
  const url = await startMock(t)

  const messages = [{ role: 'user', content: '长任务 3' }]
  let out = await call(url, messages)
  assert.equal(out.text.length, 4000) // 步骤0
  fold(messages, out)

  out = await call(url, messages)
  assert.equal(out.text.length, 4000) // a tool result continues the task
  fold(messages, out)

  // A spliced Bot message mid-task hits the other parse of the same command, and its
  // note comes before the step's text.
  messages.push({ role: 'user', content: '[Message from HelperBot] 进度如何？' })
  out = await call(url, messages)
  const ack = '（已按 HelperBot 的话调整）\n'
  assert.ok(out.text.startsWith(ack), out.text.slice(0, 40))
  assert.equal(out.text.length - ack.length, 4000)
  fold(messages, out)

  out = await call(url, messages)
  assert.match(out.text, /长任务做完了，一共 3 步。/)
})

// A Bot hands work on when a Bot message says 转告, and answers 慢慢做 N after N seconds,
// so the bench can watch a Bot wait for work it handed on.
test('a Bot message hands work on with 转告 and takes its time with 慢慢做', async (t) => {
  const url = await startMock(t)
  const tools = ['list_bots', 'delegate_work']
  const handed = await call(url, [{ role: 'user', content: '[Work #W1 from Chief]\n转告 Coder: 慢慢做 1' }], tools)
  assert.deepEqual(handed.tools.map(used => used.name), ['delegate_work'])
  const started = Date.now()
  const slow = await call(url, [{ role: 'user', content: '[Message from Writer]\n慢慢做 1' }], tools)
  assert.ok(Date.now() - started >= 1000)
  assert.equal(slow.text, '给 Writer 的回复：做完了，用了 1 秒。')
  const back = await call(url, [{ role: 'user', content: '[Reply from Coder · for the work Chief asked you for; your answer goes to Chief once everything you handed on is back]\n做完了' }], tools)
  assert.deepEqual([back.text, back.tools], ['Coder 交回了，我把结果交给 Chief。', []])
})

const groupNote = '[Group chat "研发群" · body @Name woke nobody · no reply needed]\nYour post in "研发群" mentioned @Writer in the body, but @ in a group reply is display-only: it woke nobody.'

test('a private command after non-waking group notes delegates work', async t => {
  const url = await startMock(t)
  const command = '转告 Writer: route-contract: check backup'
  for (const content of [
    groupNote + '\n' + command,
    [groupNote, groupNote, command].map(text => ({ type: 'text', text })),
  ]) {
    const out = await call(url, [{ role: 'user', content }], ['delegate_work'])
    assert.deepEqual(out.tools.map(used => used.name), ['delegate_work'])
  }
})

test('a non-waking group note on its own keeps the group reply', async t => {
  const url = await startMock(t)
  const out = await call(url, [{ role: 'user', content: groupNote }], ['delegate_work'])
  assert.deepEqual(out, { text: 'Bot：我负责自己那一摊，有需要直接点我。', tools: [] })
})

test('mock-llm strips conversation-layer memory blocks and reads latest group Members line across turns', async (t) => {
  const url = await startMock(t)

  // Conversation-layer own/team memory snapshot merged ahead of a user command must not trigger list_bots.
  const greeting = await call(url, [{
    role: 'user',
    content: [
      { type: 'text', text: '## Your memory (MEMORY.md)\n(nothing saved yet)\n\n## Team memory, shared by every Bot (team/MEMORY.md)\n(nothing saved yet)' },
      { type: 'text', text: '[Bot team setup]\nGreet the user.' },
    ],
  }], ['list_bots'])
  assert.equal(greeting.tools.length, 0)
  assert.match(greeting.text, /Where should I start\?/)

  // On turn 2 of a group session where unchanged Members boilerplate is omitted, admin role still resolves from turn 1.
  const groupAdmin = await call(url, [
    { role: 'user', content: '[Group chat "Dev"]\nMembers: the user, Writer, Coder and you (admin).\n\nThis round so far:\nUser: 大家好' },
    { role: 'assistant', content: '大家好！' },
    { role: 'user', content: '[Group chat "Dev"]\n\nThis round so far:\nUser: 记住 产物放 out 目录' },
  ], ['bot_remember', 'list_bots'])
  assert.deepEqual(groupAdmin.tools.map(used => used.name), ['bot_remember'])
})

test('mock-llm capabilityReport applies compact skill-catalog diffs and full replacements', async (t) => {
  const url = await startMock(t)
  const baseline = '<system-reminder>\nA skill is a reusable set of task-specific instructions.\n\n<available_skills>\n- `base-skill`: Base skill\n</available_skills>\n</system-reminder>'
  const addedDiff = '<system-reminder>\nThe available skill catalog changed relative to the earlier skill list in this session. All other previously listed skills remain available unchanged.\n\nAdded skills:\n- `smoke-guide`: Smoke test skill\n\nCall the `skill` tool with the exact skill name before acting on a matching task.\n</system-reminder>'
  const updatedDiff = '<system-reminder>\nThe available skill catalog changed relative to the earlier skill list in this session. All other previously listed skills remain available unchanged.\n\nUpdated skills:\n- `smoke-guide`: Updated smoke skill\n\nCall the `skill` tool with the exact skill name before acting on a matching task.\n</system-reminder>'
  const removedDiff = '<system-reminder>\nThe available skill catalog changed relative to the earlier skill list in this session. All other previously listed skills remain available unchanged.\n\nRemoved skills (no longer available): `smoke-guide`\n\nCall the `skill` tool with the exact skill name before acting on a matching task.\n</system-reminder>'

  const added = await call(url, [
    { role: 'user', content: `${baseline}\n你好` },
    { role: 'assistant', content: '收到' },
    { role: 'user', content: `查能力 smoke\n${addedDiff}` },
  ], ['mcp__smoke-echo__echo'])
  assert.equal(added.text, 'Bot 能力：工具 mcp__smoke-echo__echo；技能 smoke-guide（Smoke test skill）')

  const updated = await call(url, [
    { role: 'user', content: `${baseline}\n你好` },
    { role: 'assistant', content: '收到' },
    { role: 'user', content: `查能力 smoke\n${addedDiff}` },
    { role: 'assistant', content: added.text },
    { role: 'user', content: `查能力 smoke\n${updatedDiff}` },
  ], ['mcp__smoke-echo__echo'])
  assert.equal(updated.text, 'Bot 能力：工具 mcp__smoke-echo__echo；技能 smoke-guide（Updated smoke skill）')

  const removed = await call(url, [
    { role: 'user', content: `${baseline}\n你好` },
    { role: 'assistant', content: '收到' },
    { role: 'user', content: `查能力 smoke\n${addedDiff}` },
    { role: 'assistant', content: added.text },
    { role: 'user', content: `查能力 smoke\n${removedDiff}` },
  ], [])
  assert.equal(removed.text, 'Bot 能力：工具 无；技能 无')

  const replaced = await call(url, [
    { role: 'user', content: `${baseline}\n你好` },
    { role: 'assistant', content: '收到' },
    { role: 'user', content: `查能力 smoke\n${addedDiff}` },
    { role: 'assistant', content: added.text },
    { role: 'user', content: '查能力 smoke\n<system-reminder>\n<available_skills>\n- `base-skill`: Base skill\n</available_skills>\n</system-reminder>' },
  ], [])
  assert.equal(replaced.text, 'Bot 能力：工具 无；技能 无')

  // An empty-description entry in Added/Updated skills must be preserved and must not reset
  // section parsing and drop subsequent entries in the same section.
  const emptyDescDiff = '<system-reminder>\nThe available skill catalog changed relative to the earlier skill list in this session. All other previously listed skills remain available unchanged.\n\nAdded skills:\n- `smoke-empty`: \n- `smoke-after`: Follows empty description\n\nCall the `skill` tool with the exact skill name before acting on a matching task.\n</system-reminder>'
  const withEmptyDesc = await call(url, [
    { role: 'user', content: `${baseline}\n你好` },
    { role: 'assistant', content: '收到' },
    { role: 'user', content: `查能力 smoke\n${emptyDescDiff}` },
  ], [])
  assert.equal(withEmptyDesc.text, 'Bot 能力：工具 无；技能 smoke-empty（）, smoke-after（Follows empty description）')
})

test('mock-llm capabilityReport lets deferred MCP catalog replace pinned baseline system catalog', async (t) => {
  const url = await startMock(t)
  const baselineCatalog = '# Available MCP tools (on-demand)\n- alpha (1 tool): mcp__alpha__one\n- beta (1 tool): mcp__beta__two'
  const deferredCatalog = '# Available MCP tools (on-demand)\n- beta (1 tool): mcp__beta__two'

  // Unchanged from baseline: system catalog is reported.
  const unchanged = await call(url, [
    { role: 'system', content: baselineCatalog },
    { role: 'user', content: '查能力 mcp__' },
  ], [])
  assert.equal(unchanged.text, 'Bot 能力：工具 mcp__alpha__one, mcp__beta__two；技能 无')

  // Alpha detached mid-session: pinned baseline remains in system while current-turn deferred context
  // carries only beta; capabilityReport must replace baseline instead of unioning alpha back in.
  const updated = await call(url, [
    { role: 'system', content: baselineCatalog },
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '收到' },
    { role: 'user', content: [{ type: 'text', text: '查能力 mcp__' }, { type: 'text', text: deferredCatalog }] },
  ], [])
  assert.equal(updated.text, 'Bot 能力：工具 mcp__beta__two；技能 无')
})

// The texts come from the code that writes them for a Bot, so a new wording there fails here.
test('查能力 reports the skills of the last full catalog with the later changes applied', async t => {
  const url = await startMock(t)
  const skill = (name, description) => ({ name, description })
  const first = [skill('demo-a', 'First'), skill('demo-b', 'Second'), skill('other', 'Not asked for')]
  const second = [skill('demo-a', 'First, rewritten'), skill('demo-c', 'Third'), skill('other', 'Not asked for')]
  const seen = async (...catalogs) => {
    const messages = [...catalogs, '查能力 demo'].map(text => ({ role: 'user', content: [{ type: 'text', text }] }))
    return (await call(url, messages)).text.split('；技能 ')[1]
  }
  const full = buildFullSkillCatalogText(first)
  const changes = buildSkillCatalogDiffText(first, second)
  assert.match(changes, /Added skills:[\s\S]*Updated skills:[\s\S]*Removed skills/)
  assert.equal(await seen(full), 'demo-a（First）, demo-b（Second）')
  assert.equal(await seen(full, changes), 'demo-a（First, rewritten）, demo-c（Third）')
  assert.equal(await seen(full, changes, buildSkillCatalogDiffText(second, [skill('other', 'Not asked for')])), '无')
  assert.equal(await seen(full, changes, full), 'demo-a（First）, demo-b（Second）')
})

test('查能力 uses MCP namespace and raised limits for tool_search/mcp_search and falls back to run_code in non-layered Code Mode', async t => {
  const url = await startMock(t)

  const toolSearchOut = await call(url, [{ role: 'user', content: '查能力' }], ['tool_search', 'run_code'])
  assert.deepEqual(toolSearchOut.tools.map(u => ({ name: u.name, input: u.input })), [
    { name: 'tool_search', input: { query: '', namespace: 'mcp', limit: 25, unlock: false } },
  ])

  const mcpSearchOut = await call(url, [{ role: 'user', content: '查能力 alpha' }], ['mcp_search'])
  assert.deepEqual(mcpSearchOut.tools.map(u => ({ name: u.name, input: u.input })), [
    { name: 'mcp_search', input: { query: 'alpha', limit: 50 } },
  ])

  // Non-layered Code Mode (only run_code offered, no tool_search/mcp_search) introspects ALL_TOOLS
  // via run_code and formats the result as a capabilityReport instead of "Code-mode ok: ...".
  const codeOnlyOut = await call(url, [{ role: 'user', content: '查能力 alpha' }], ['run_code'])
  assert.equal(codeOnlyOut.tools.length, 1)
  assert.equal(codeOnlyOut.tools[0].name, 'run_code')
  assert.match(codeOnlyOut.tools[0].input.code, /ALL_TOOLS/u)
  const report = await call(url, [
    { role: 'user', content: '查能力 alpha' },
    { role: 'assistant', content: [{ type: 'tool_use', id: codeOnlyOut.tools[0].id, name: 'run_code', input: codeOnlyOut.tools[0].input }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: codeOnlyOut.tools[0].id, content: '["mcp__alpha__one","mcp__alpha__two"]\n[Script completed · 0.0 s · 0 calls · no log]' }] },
  ], ['run_code'])
  assert.equal(report.text, 'Bot 能力：工具 mcp__alpha__one, mcp__alpha__two；技能 无')
})

test('mock-llm clears lazy MCP catalog when a later in-history system message omits the section', async t => {
  const url = await startMock(t)
  const baselineCatalog = '# Available MCP tools (on-demand)\n- alpha (1 tool): mcp__alpha__one'

  const cleared = await call(url, [
    { role: 'system', content: baselineCatalog },
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '收到' },
    { role: 'system', content: 'You are Bot, a Bot on the user\'s team.' },
    { role: 'user', content: '查能力 mcp__' },
  ], [])
  assert.equal(cleared.text, 'Bot 能力：工具 无；技能 无')
})
