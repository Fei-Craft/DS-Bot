import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { classifyCommand, install, splitPatchDeletes } from '../src/host/recycle-bin.js'

function harness({ enabled = true, bot = true, extras = [] } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-trash-'))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  const listeners = []
  const ctx = {
    on(name, listener) { if (name === 'tools/execute') listeners.push(listener) },
    effect(run) { run() },
    systemPrompt: { section() {} },
  }
  install({
    ctx,
    config: { recycleBin: enabled },
    home,
    isBotSession: id => bot === true && id === 'sess',
    sessionFolder: () => workspace,
    extraDirsOfSession: () => extras,
  })
  return {
    home,
    workspace,
    run: listeners[0],
    stop: () => rmSync(home, { recursive: true, force: true, maxRetries: 5 }),
  }
}

function execOf(name, workspace, args) {
  return {
    name,
    arguments: args,
    agent: { id: 'sess', session: { id: 'sess', header: { cwd: workspace } } },
  }
}

function trashPayloads(home) {
  const root = join(home, 'trash')
  if (!existsSync(root)) return []
  const found = []
  for (const stamp of readdirSync(root)) {
    const payload = join(root, stamp, 'payload')
    if (!existsSync(payload)) continue
    for (const name of readdirSync(payload)) {
      found.push({
        path: join(payload, name),
        entry: JSON.parse(readFileSync(join(root, stamp, 'entry.json'), 'utf8')),
      })
    }
  }
  return found
}

test('classifyCommand moves an explicit rm and refuses what it cannot read', () => {
  assert.equal(classifyCommand('rm notes.txt').action, 'trash')
  assert.equal(classifyCommand('sudo rm -rf -- notes.txt').action, 'trash')
  assert.equal(classifyCommand("bash -c 'rm notes.txt'").action, 'trash')
  assert.equal(classifyCommand('echo hi').action, 'passthrough')
  assert.equal(classifyCommand('git rm --cached notes.txt').action, 'passthrough')
  assert.equal(classifyCommand('rm *.txt').action, 'refuse')
  assert.equal(classifyCommand('rm notes.txt && echo hi').action, 'refuse')
  assert.equal(classifyCommand('find . -delete').action, 'refuse')
  assert.equal(classifyCommand('git clean -fd').action, 'refuse')
  assert.equal(classifyCommand('git rm notes.txt').action, 'refuse')
  assert.equal(classifyCommand('python -c "import os; os.remove(\'notes.txt\')"').action, 'refuse')
  assert.equal(classifyCommand('Remove-Item -LiteralPath notes.txt', { tool: 'pwsh' }).action, 'trash')
})

test('splitPatchDeletes keeps every section except Delete File', () => {
  const split = splitPatchDeletes('*** Begin Patch\n*** Update File: keep.txt\n@@\n-a\n+b\n*** Delete File: notes.txt\n*** End Patch')
  assert.deepEqual(split.deletes, ['notes.txt'])
  assert.equal(split.hasOtherOps, true)
  assert.equal(split.input.includes('Delete File'), false)
  assert.equal(split.input.includes('Update File: keep.txt'), true)
  const only = splitPatchDeletes('*** Begin Patch\n*** Delete File: notes.txt\n*** End Patch')
  assert.equal(only.hasOtherOps, false)
})

test('a turned-off recycle bin still deletes through the tool', async t => {
  const env = harness({ enabled: false })
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  let called = false
  const result = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => {
    called = true
    rmSync(file)
    return { isError: false, value: { removed: true } }
  })
  assert.equal(called, true)
  assert.equal(result.value.removed, true)
  assert.equal(existsSync(file), false)
  assert.deepEqual(trashPayloads(env.home), [])
})

test('an enabled recycle bin moves an rm into the trash and does not run the tool', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  let called = false
  const result = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  const [kept] = trashPayloads(env.home)
  assert.equal(readFileSync(kept.path, 'utf8'), 'hello')
  assert.equal(kept.entry.from, file)
  assert.equal(kept.entry.tool, 'bash')
})

test('an enabled recycle bin moves a directory for rm -r and refuses rm of a directory', async t => {
  const env = harness()
  t.after(env.stop)
  const dir = join(env.workspace, 'logs')
  mkdirSync(dir)
  writeFileSync(join(dir, 'today.txt'), 'x')
  const refused = await env.run(execOf('bash', env.workspace, { command: 'rm logs' }), async () => { throw new Error('ran') })
  assert.equal(refused.isError, true)
  assert.equal(existsSync(join(dir, 'today.txt')), true)
  const moved = await env.run(execOf('bash', env.workspace, { command: 'rm -r logs' }), async () => { throw new Error('ran') })
  assert.equal(moved.isError, false)
  assert.equal(existsSync(dir), false)
  const [kept] = trashPayloads(env.home)
  assert.equal(readFileSync(join(kept.path, 'today.txt'), 'utf8'), 'x')
})

test('an enabled recycle bin refuses a delete outside the working folder', async t => {
  const env = harness()
  t.after(env.stop)
  const outside = join(env.home, 'outside.txt')
  writeFileSync(outside, 'keep')
  let called = false
  const result = await env.run(execOf('bash', env.workspace, { command: `rm ${outside}` }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(result.isError, true)
  assert.equal(existsSync(outside), true)
  assert.equal(readFileSync(outside, 'utf8'), 'keep')
})

test('an enabled recycle bin refuses a wildcard and a mixed command', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const wildcard = await env.run(execOf('bash', env.workspace, { command: 'rm *.txt' }), async () => { throw new Error('ran') })
  assert.equal(wildcard.isError, true)
  assert.equal(existsSync(file), true)
  const mixed = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt && echo hi' }), async () => { throw new Error('ran') })
  assert.equal(mixed.isError, true)
  assert.equal(existsSync(file), true)
})

test('an enabled recycle bin moves a PowerShell Remove-Item', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run(execOf('pwsh', env.workspace, { command: 'Remove-Item -LiteralPath notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
})

test('an enabled recycle bin moves an apply_patch Delete File and still applies the rest', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const call = execOf('apply_patch', env.workspace, {
    input: '*** Begin Patch\n*** Update File: keep.txt\n@@\n-a\n+b\n*** Delete File: notes.txt\n*** End Patch',
  })
  const result = await env.run(call, async () => {
    return { isError: false, content: [{ type: 'text', text: 'patched' }] }
  })
  const seen = call.arguments.input
  assert.equal(existsSync(file), false)
  assert.equal(seen.includes('Delete File'), false)
  assert.equal(seen.includes('Update File: keep.txt'), true)
  assert.equal(result.content.at(-1).text.includes('recycle bin'), true)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
})

test('a delete-only apply_patch does not call the tool once the file is in the trash', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  let called = false
  const result = await env.run(execOf('apply_patch', env.workspace, {
    input: '*** Begin Patch\n*** Delete File: notes.txt\n*** End Patch',
  }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
})

test('an enabled recycle bin leaves a command that does not delete on the tool', async t => {
  const env = harness()
  t.after(env.stop)
  let called = false
  await env.run(execOf('bash', env.workspace, { command: 'echo hi' }), async () => { called = true; return { isError: false } })
  assert.equal(called, true)
  await env.run(execOf('write', env.workspace, { file_path: 'notes.txt' }), async () => { called = 'write'; return { isError: false } })
  assert.equal(called, 'write')
})

test('a session that is not a Bot still deletes when the recycle bin is on', async t => {
  const env = harness({ bot: false })
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  let called = false
  await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => {
    called = true
    rmSync(file)
    return { isError: false }
  })
  assert.equal(called, true)
  assert.equal(existsSync(file), false)
  assert.deepEqual(trashPayloads(env.home), [])
})
