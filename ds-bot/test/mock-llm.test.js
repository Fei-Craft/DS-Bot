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

// A guarded tool answers the first call with a receipt, not with the action. The scripted
// commands must confirm it once with the same tool so a bench run actually executes.
test('a guarded tool receipt is confirmed once, then its result is reported', async (t) => {
  const url = await startMock(t)
  const tools = ['delete_group']
  const messages = [{ role: 'user', content: '调用 delete_group {"group":"Ops"}' }]
  const first = await call(url, messages, tools)
  assert.deepEqual(first.tools.map(used => used.name), ['delete_group'])
  assert.deepEqual(first.tools[0].input, { group: 'Ops' })
  const receipt = 'This will do more than it looks like it does.\n\n- deletes the group chat "Ops"\n\nIf that is what you want, call the same tool again with confirm: "receipt-0123456789abcdef".\nIt is good for this one call and this exact state of the group.'
  messages.push(
    { role: 'assistant', content: first.tools.map(used => ({ type: 'tool_use', id: used.id, name: used.name, input: used.input })) },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: first.tools[0].id, content: receipt }] },
  )
  const second = await call(url, messages, tools)
  assert.equal(second.tools.length, 1, 'the mock re-sends the confirmed call once')
  assert.equal(second.tools[0].name, 'delete_group')
  assert.deepEqual(second.tools[0].input, { group: 'Ops', confirm: 'receipt-0123456789abcdef' })
  // The confirmed call's own result is reported normally and is not confirmed again.
  messages.push(
    { role: 'assistant', content: second.tools.map(used => ({ type: 'tool_use', id: used.id, name: used.name, input: used.input })) },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: second.tools[0].id, content: 'Deleted "Ops". Its history is archived.' }] },
  )
  const done = await call(url, messages, tools)
  assert.equal(done.tools.length, 0)
  assert.match(done.text, /办好了：Deleted "Ops"/)
})

const RECEIPT_SAMPLE = 'This will do more than it looks like it does.\n\n- does the guarded thing\n\nIf that is what you want, call the same tool again with confirm: "receipt-0123456789abcdef".\nIt is good for this one call and this exact state of the group.'
const toolPair = (used, content) => ([
  { role: 'assistant', content: [{ type: 'tool_use', id: used.id, name: used.name, input: used.input }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: used.id, content }] },
])

test('a receipt-like result from an unguarded tool is never auto-confirmed', async (t) => {
  const url = await startMock(t)
  const messages = [{ role: 'user', content: '调用 bash {"command":"echo receipt"}' }]
  const first = await call(url, messages, ['bash'])
  assert.deepEqual(first.tools.map(used => used.name), ['bash'])
  messages.push(...toolPair(first.tools[0], RECEIPT_SAMPLE))
  const second = await call(url, messages, ['bash'])
  assert.equal(second.tools.length, 0, 'bash is not a guarded tool, so the receipt text is just output')
})

test('a group_goal show result is not treated as a guarded stop receipt', async (t) => {
  const url = await startMock(t)
  const messages = [{ role: 'user', content: '调用 group_goal {"action":"show"}' }]
  const first = await call(url, messages, ['group_goal'])
  assert.deepEqual(first.tools.map(used => used.name), ['group_goal'])
  assert.equal(first.tools[0].input.action, 'show')
  messages.push(...toolPair(first.tools[0], RECEIPT_SAMPLE))
  const second = await call(url, messages, ['group_goal'])
  assert.equal(second.tools.length, 0, 'only group_goal with action stop is confirmed on a receipt')
})

test('a refused cancel_work or stop_bot confirmation is reported as not done', async (t) => {
  const url = await startMock(t)
  const refusal = 'Writer is not running right now, so there is nothing to stop. Use delegate_work to assign work.'
  for (const [command, toolName, successText] of [
    ['撤单 W1', 'cancel_work', '已静默取消该任务。'],
    ['叫停 Writer: 收尾', 'stop_bot', null],
  ]) {
    const messages = [{ role: 'user', content: command }]
    const first = await call(url, messages, [toolName])
    assert.deepEqual(first.tools.map(used => used.name), [toolName])
    messages.push(...toolPair(first.tools[0], RECEIPT_SAMPLE))
    const confirmed = await call(url, messages, [toolName])
    assert.equal(confirmed.tools.length, 1, `${toolName}: the mock confirms the receipt once`)
    assert.equal(confirmed.tools[0].input.confirm, 'receipt-0123456789abcdef')
    messages.push(...toolPair(confirmed.tools[0], refusal))
    const reported = await call(url, messages, [toolName])
    assert.match(reported.text, /没办成/, `${toolName}: the refusal is reported as not done`)
    if (successText !== null) assert.doesNotMatch(reported.text, new RegExp(successText), `${toolName}: no success wording for a refusal`)
    assert.doesNotMatch(reported.text, /已叫停/, 'stop_bot: no success wording for a refusal')
  }
})

test('a group_goal stop success says stopped and a failure says not done', async (t) => {
  const url = await startMock(t)
  const run = async (final) => {
    const messages = [{ role: 'user', content: '调用 group_goal {"action":"stop","reason":"tidy"}' }]
    const first = await call(url, messages, ['group_goal'])
    assert.deepEqual(first.tools.map(used => used.name), ['group_goal'])
    messages.push(...toolPair(first.tools[0], RECEIPT_SAMPLE))
    const confirmed = await call(url, messages, ['group_goal'])
    assert.equal(confirmed.tools[0].input.confirm, 'receipt-0123456789abcdef')
    messages.push(...toolPair(confirmed.tools[0], final))
    return call(url, messages, ['group_goal'])
  }
  const success = await run('Goal "Ship" was stopped: tidy.\nStopped.')
  assert.match(success.text, /已停止该目标/, 'a successful stop is reported as stopped')
  const stale = await run('The group changed since you read the list, so that confirmation no longer applies.')
  assert.match(stale.text, /没办成/, 'a stale confirmation is reported as not done')
  const refused = await run('reason is required for stop.')
  assert.match(refused.text, /没办成/, 'a precheck refusal is reported as not done')
})
