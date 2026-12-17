import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { classifyCommand, install, splitPatchDeletes } from '../src/host/recycle-bin.js'

function harness({ enabled = true, bot = true, extras = [], home, sessionFolder, approval, sandboxPolicy, readOnly, inScheduledCheck, outcome = 'allowed-once', localAgent = false } = {}) {
  if (home === undefined) home = mkdtempSync(join(tmpdir(), 'ds-bot-trash-'))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const listeners = []
  const services = new Map()
  services.set('approval', approval ?? { request: async () => outcome })
  if (sandboxPolicy !== undefined) services.set('sandboxPolicy', sandboxPolicy)
  const ctx = {
    on(name, listener) { if (name === 'tools/execute') listeners.push(listener) },
    effect(run) { run() },
    systemPrompt: { section() {} },
    get(name) { return services.get(name) },
  }
  const asked = []
  const rt = {
    ctx,
    config: { recycleBin: enabled },
    home,
    isBotSession: id => bot === true && id === 'sess',
    isLocalAgentSession: () => localAgent === true,
    sessionFolder: sessionFolder ?? (() => workspace),
    extraDirsOfSession: () => extras,
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(inScheduledCheck !== undefined ? { inScheduledCheck } : {}),
    requestActionApproval: async (request, evidence, options) => {
      asked.push({ request, evidence, options })
      return outcome
    },
  }
  install(rt)
  return {
    home,
    workspace,
    asked,
    run: listeners[0],
    stop: () => {
      try {
        rmSync(realpathSync(home), { recursive: true, force: true, maxRetries: 5 })
      } catch {
        // already gone
      }
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

function execOf(name, workspace, args, headerCwd = workspace) {
  return {
    name,
    arguments: args,
    agent: { id: 'sess', session: { id: 'sess', header: { cwd: headerCwd } } },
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

test('splitPatchDeletes never reads a hunk line quoting a Delete File header', () => {
  const input = '*** Begin Patch\n*** Update File: docs.md\n@@\n example intro\n *** Delete File: foo.txt\n+new line\n*** End Patch'
  const split = splitPatchDeletes(input)
  assert.deepEqual(split.deletes, [])
  assert.equal(split.input, input)
  const added = '*** Begin Patch\n*** Add File: sample.txt\n+*** Delete File: foo.txt\n*** End Patch'
  assert.deepEqual(splitPatchDeletes(added).deletes, [])
  const removed = '*** Begin Patch\n*** Update File: sample.txt\n@@\n-*** Delete File: foo.txt\n*** End Patch'
  assert.deepEqual(splitPatchDeletes(removed).deletes, [])
})

test('classifyCommand keeps quoted names and refuses deletes hidden in groups, loops, or env wrappers', () => {
  assert.equal(classifyCommand('(rm notes.txt)').action, 'trash')
  assert.equal(classifyCommand('{ rm notes.txt; }').action, 'trash')
  assert.equal(classifyCommand('( (rm notes.txt) )').action, 'trash')
  assert.equal(classifyCommand('! rm notes.txt').action, 'trash')
  assert.equal(classifyCommand('! (rm notes.txt)').action, 'trash')
  assert.equal(classifyCommand('if rm a.txt; then rm b.txt; fi').action, 'trash')
  const quoted = classifyCommand('rm -rf -- "backup (2026)"')
  assert.equal(quoted.action, 'trash')
  assert.deepEqual(quoted.ops[0].paths, ['backup (2026)'])
  assert.deepEqual(classifyCommand("rm -rf -- 'backup (2026)'").ops[0].paths, ['backup (2026)'])
  assert.deepEqual(classifyCommand('rm file{1}.txt').ops[0].paths, ['file{1}.txt'])
  assert.equal(classifyCommand('# cleanup\nrm -rf notes.txt').action, 'trash')
  assert.equal(classifyCommand('echo start\nrm notes.txt').action, 'refuse')
  assert.equal(classifyCommand('if [ -f a.txt ]; then rm a.txt; fi').action, 'refuse')
  assert.equal(classifyCommand('if [ -f x ]; then (rm x); fi').action, 'refuse')
  assert.equal(classifyCommand('case x in x) rm x ;; esac').action, 'refuse')
  assert.equal(classifyCommand('fn() { rm x; }; fn').action, 'refuse')
  assert.equal(classifyCommand('for f in a.txt b.txt; do rm "$f"; done').action, 'refuse')
  assert.equal(classifyCommand('for f in a.txt b.txt; do rm a.txt; done').action, 'refuse')
  assert.equal(classifyCommand('for f in x; do (rm x); done').action, 'refuse')
  assert.equal(classifyCommand('while read f; do rm "$f"; done < list.txt').action, 'refuse')
  assert.equal(classifyCommand('for f in a.txt; do "$f"; done').action, 'refuse')
  assert.equal(classifyCommand('for f in a.txt; do echo "$f"; done').action, 'passthrough')
  assert.equal(classifyCommand('while [ -f a.txt ]; do echo hi; done').action, 'passthrough')
  assert.equal(classifyCommand('env -C sub rm notes.txt').action, 'refuse')
  assert.equal(classifyCommand('env --chdir sub rm notes.txt').action, 'refuse')
  assert.equal(classifyCommand('env -S "rm -rf notes.txt"').action, 'refuse')
  assert.equal(classifyCommand('env --split-string "rm notes.txt"').action, 'refuse')
  assert.equal(classifyCommand('env -C sub echo hi').action, 'passthrough')
  assert.equal(classifyCommand('env FOO=1 rm notes.txt').action, 'trash')
  assert.equal(classifyCommand('if (Test-Path x) { Remove-Item x }', { tool: 'pwsh' }).action, 'refuse')
  assert.equal(classifyCommand('{ Remove-Item -LiteralPath notes.txt }', { tool: 'pwsh' }).action, 'trash')
})

test('a malformed apply_patch input is left for apply_patch to reject', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  let called = false
  const result = await env.run(execOf('apply_patch', env.workspace, {
    input: '*** Begin Patch\n*** Delete File: notes.txt',
  }), async () => {
    called = true
    return { isError: true, error: { message: 'Invalid patch' }, content: [{ type: 'text', text: 'Error: Invalid patch' }] }
  })
  assert.equal(called, true)
  assert.equal(result.isError, true)
  assert.equal(existsSync(file), true)
  assert.deepEqual(trashPayloads(env.home), [])
})

test('a mixed apply_patch moves deletes only after apply_patch succeeds', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const input = '*** Begin Patch\n*** Update File: keep.txt\n@@\n-a\n+b\n*** Delete File: notes.txt\n*** End Patch'
  const failed = await env.run(execOf('apply_patch', env.workspace, { input }), async () => {
    return { isError: true, error: { message: 'denied' }, content: [{ type: 'text', text: 'Error: denied' }] }
  })
  assert.equal(failed.isError, true)
  assert.equal(existsSync(file), true, 'a refused patch must not strand the deleted file')
  assert.deepEqual(trashPayloads(env.home), [])
  const ok = await env.run(execOf('apply_patch', env.workspace, { input }), async () => {
    return { isError: false, content: [{ type: 'text', text: 'patched' }] }
  })
  assert.equal(ok.isError !== true, true)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
})

test('an enabled recycle bin does not move anything in a read-only window', async t => {
  for (const ro of [
    { readOnly: () => 'Another DS Bot window holds the team' },
    { inScheduledCheck: () => true },
    { sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) } },
  ]) {
    const env = harness(ro)
    t.after(env.stop)
    const file = join(env.workspace, 'notes.txt')
    writeFileSync(file, 'hello')
    let called = false
    await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => { called = true; return { isError: true } })
    assert.equal(called, true, 'the delete must reach the real tool, which owns the read-only error')
    writeFileSync(file, 'hello')
    assert.deepEqual(trashPayloads(env.home), [])
    rmSync(file, { force: true })
  }
})

test('an enabled recycle bin resolves relative deletes against the live session folder', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  const file = join(sub, 'notes.txt')
  writeFileSync(file, 'hello')
  // session.header.cwd still names the original workspace while the live
  // session folder moved into the subfolder.
  const sessionFolder = () => sub
  const dynamic = harness({ home: env.home, sessionFolder })
  const result = await dynamic.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
})

test('an enabled recycle bin still accepts absolute deletes of the workspace after the session moved into a subfolder', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  const top = join(env.workspace, 'top.txt')
  writeFileSync(top, 'hello')
  const sessionFolder = () => sub
  const dynamic = harness({ home: env.home, sessionFolder })
  const result = await dynamic.run(execOf('bash', env.workspace, { command: `rm ${top.replace(/\\/g, '/')}` }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(top), false)
})

test('an enabled recycle bin refuses a relative delete through terminal_send', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const relative = await env.run(execOf('terminal_send', env.workspace, { text: 'rm notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(relative.isError, true)
  assert.equal(existsSync(file), true)
  assert.match(String(relative.content?.[0]?.text ?? ''), /pass the delete path in full/)
  const absolute = await env.run(execOf('terminal_send', env.workspace, { text: `rm ${file.replace(/\\/g, '/')}` }), async () => { throw new Error('ran') })
  assert.equal(absolute.isError, false)
  assert.equal(existsSync(file), false)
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

test('an enabled recycle bin refuses a second delete when the trash root is reached through a symlink', async t => {
  const realHome = mkdtempSync(join(tmpdir(), 'ds-bot-trash-'))
  const linkDir = mkdtempSync(join(tmpdir(), 'ds-bot-trash-link-'))
  const home = join(linkDir, 'home')
  symlinkSync(realHome, home, 'junction')
  assert.notEqual(home, realpathSync(home))
  const env = harness({ home })
  t.after(() => {
    env.stop()
    rmSync(linkDir, { recursive: true, force: true, maxRetries: 5 })
  })
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const moved = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(moved.isError, false)
  const [kept] = trashPayloads(env.home)
  assert.equal(readFileSync(kept.path, 'utf8'), 'hello')
  const realPayload = realpathSync(kept.path).replace(/\\/g, '/')
  const again = await env.run(execOf('bash', env.workspace, { command: `rm ${realPayload}` }), async () => { throw new Error('ran') })
  assert.equal(again.isError, true)
  assert.match(String(again.content?.[0]?.text ?? ''), /already in the recycle bin/)
  assert.equal(existsSync(realPayload), true)
  assert.equal(readFileSync(realPayload, 'utf8'), 'hello')
})

test('an enabled recycle bin does not treat a tool workdir or cwd as an allowed root', async t => {
  const env = harness()
  t.after(env.stop)
  const secret = join(env.home, 'secret.txt')
  writeFileSync(secret, 'keep')
  for (const args of [
    { command: 'rm secret.txt', workdir: env.home },
    { command: 'rm secret.txt', cwd: env.home },
    { command: `rm ${secret}`, workdir: env.home },
  ]) {
    const result = await env.run(execOf('bash', env.workspace, args), async () => { throw new Error('ran') })
    assert.equal(result.isError, true, JSON.stringify(args))
    assert.equal(existsSync(secret), true)
    assert.equal(readFileSync(secret, 'utf8'), 'keep')
  }
  assert.deepEqual(trashPayloads(env.home), [])
})

test('an enabled recycle bin still moves a relative rm from a workdir inside the working folder', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  const file = join(sub, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt', workdir: sub }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
})

test('an enabled recycle bin moves a delete from an extra folder after the user approves it', async t => {
  const extra = mkdtempSync(join(tmpdir(), 'ds-bot-extra-'))
  t.after(() => rmSync(extra, { recursive: true, force: true, maxRetries: 5 }))
  const env = harness({ extras: [extra] })
  t.after(env.stop)
  const file = join(extra, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run(execOf('bash', env.workspace, { command: `rm ${file.replace(/\\/g, '/')}` }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
  assert.equal(env.asked.length, 1)
  assert.deepEqual(env.asked[0].evidence.paths, [file])
  assert.deepEqual(env.asked[0].options, { allowFullAccess: true })
})

test('an enabled recycle bin does not move a delete from an extra folder the user rejects', async t => {
  const extra = mkdtempSync(join(tmpdir(), 'ds-bot-extra-'))
  t.after(() => rmSync(extra, { recursive: true, force: true, maxRetries: 5 }))
  const env = harness({ extras: [extra], outcome: 'rejected' })
  t.after(env.stop)
  const file = join(extra, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run(execOf('bash', env.workspace, { command: `rm ${file.replace(/\\/g, '/')}` }), async () => { throw new Error('ran') })
  assert.equal(result.isError, true)
  assert.equal(existsSync(file), true)
  assert.deepEqual(trashPayloads(env.home), [])
})

test('an enabled recycle bin falls back to the session header cwd when there is no session folder', async t => {
  const env = harness({ sessionFolder: () => undefined })
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
})

test('splitPatchDeletes strips an indented Delete File and keeps an indented Add File', () => {
  const indentedDelete = '*** Begin Patch\n*** Add File: keep.txt\n+hello\n  *** Delete File: notes.txt\n*** End Patch'
  const deleted = splitPatchDeletes(indentedDelete)
  assert.deepEqual(deleted.deletes, ['notes.txt'])
  assert.equal(deleted.stripped, 1)
  assert.equal(deleted.hasOtherOps, true)
  assert.equal(deleted.input.includes('*** Delete File:'), false)
  assert.equal(deleted.input.includes('*** Add File: keep.txt'), true)
  const indentedAdd = '*** Begin Patch\n  *** Add File: keep.txt\n+hello\n*** Delete File: notes.txt\n*** End Patch'
  const added = splitPatchDeletes(indentedAdd)
  assert.equal(added.hasOtherOps, true)
  assert.deepEqual(added.deletes, ['notes.txt'])
  assert.equal(added.stripped, added.deletes.length)
  assert.equal(added.input.includes('Add File: keep.txt'), true)
  const disagreed = splitPatchDeletes('*** Begin Patch\n*** Delete File: a.txt\n*** End Patch', [
    { kind: 'delete', path: 'a.txt' },
    { kind: 'delete', path: 'b.txt' },
  ])
  assert.equal(disagreed.stripped, 1)
  assert.deepEqual(disagreed.deletes, ['a.txt', 'b.txt'])
  assert.notEqual(disagreed.stripped, disagreed.deletes.length)
})

test('an indented Delete File is removed before apply_patch runs the other changes', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const input = '*** Begin Patch\n*** Add File: keep.txt\n+hello\n  *** Delete File: notes.txt\n*** End Patch'
  const failed = await env.run(execOf('apply_patch', env.workspace, { input }), async () => {
    return { isError: true, content: [{ type: 'text', text: 'Error: denied' }] }
  })
  assert.equal(failed.isError, true)
  assert.equal(existsSync(file), true)
  const call = execOf('apply_patch', env.workspace, { input })
  const ok = await env.run(call, async () => ({ isError: false, content: [{ type: 'text', text: 'patched' }] }))
  assert.equal(ok.isError !== true, true)
  assert.equal(existsSync(file), false)
  assert.equal(call.arguments.input.includes('*** Delete File:'), false)
  assert.equal(call.arguments.input.includes('Add File: keep.txt'), true)
  const onlyAdd = '*** Begin Patch\n  *** Add File: keep.txt\n+hello\n*** Delete File: notes.txt\n*** End Patch'
  writeFileSync(file, 'hello')
  let called = false
  const kept = execOf('apply_patch', env.workspace, { input: onlyAdd })
  await env.run(kept, async () => { called = true; return { isError: false, content: [{ type: 'text', text: 'patched' }] } })
  assert.equal(called, true, 'an indented Add File is still applied')
  assert.equal(kept.arguments.input.includes('Add File: keep.txt'), true)
  assert.equal(existsSync(file), false)
})

test('a comment line and a quoted parenthesis name move the real file', async t => {
  const env = harness()
  t.after(env.stop)
  const notes = join(env.workspace, 'notes.txt')
  writeFileSync(notes, 'hello')
  let called = false
  const commented = await env.run(execOf('bash', env.workspace, { command: '# cleanup\nrm -rf notes.txt' }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(commented.isError, false)
  assert.equal(existsSync(notes), false)
  writeFileSync(notes, 'hello')
  const mixed = await env.run(execOf('bash', env.workspace, { command: 'echo start\nrm notes.txt' }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(mixed.isError, true)
  assert.equal(existsSync(notes), true)
  const real = join(env.workspace, 'backup (2026)')
  const decoy = join(env.workspace, 'backup (2026')
  writeFileSync(real, 'real')
  writeFileSync(decoy, 'decoy')
  const quoted = await env.run(execOf('bash', env.workspace, { command: 'rm -rf -- "backup (2026)"' }), async () => { throw new Error('ran') })
  assert.equal(quoted.isError, false)
  assert.equal(existsSync(real), false)
  assert.equal(readFileSync(decoy, 'utf8'), 'decoy')
})

test('env -C and env -S around a delete are refused in place', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  const parent = join(env.workspace, 'notes.txt')
  const child = join(sub, 'notes.txt')
  writeFileSync(parent, 'parent')
  writeFileSync(child, 'child')
  const chdir = await env.run(execOf('bash', env.workspace, { command: 'env -C sub rm notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(chdir.isError, true)
  assert.equal(readFileSync(parent, 'utf8'), 'parent')
  assert.equal(readFileSync(child, 'utf8'), 'child')
  const split = await env.run(execOf('bash', env.workspace, { command: 'env -S "rm -rf notes.txt"' }), async () => { throw new Error('ran') })
  assert.equal(split.isError, true)
  assert.equal(readFileSync(parent, 'utf8'), 'parent')
  assert.deepEqual(trashPayloads(env.home), [])
})

test('a read-only loop still runs, and a repeated or nested delete is moved once', async t => {
  const env = harness()
  t.after(env.stop)
  let called = false
  await env.run(execOf('bash', env.workspace, { command: 'for f in a.txt; do echo "$f"; done' }), async () => { called = true; return { isError: false } })
  assert.equal(called, true)
  const dup = join(env.workspace, 'dup.txt')
  writeFileSync(dup, 'x')
  const repeated = await env.run(execOf('bash', env.workspace, { command: 'rm -f dup.txt dup.txt' }), async () => { throw new Error('ran') })
  assert.equal(repeated.isError, false)
  assert.equal(existsSync(dup), false)
  assert.equal(trashPayloads(env.home).length, 1)
  const parent = join(env.workspace, 'parent')
  mkdirSync(parent)
  writeFileSync(join(parent, 'child'), 'x')
  const nested = await env.run(execOf('bash', env.workspace, { command: 'rm -rf parent parent/child' }), async () => { throw new Error('ran') })
  assert.equal(nested.isError, false)
  assert.equal(existsSync(parent), false)
  mkdirSync(parent)
  writeFileSync(join(parent, 'child'), 'x')
  const withoutForce = await env.run(execOf('bash', env.workspace, { command: 'rm -r parent parent/child' }), async () => { throw new Error('ran') })
  assert.equal(withoutForce.isError, false)
  assert.equal(existsSync(parent), false)
  writeFileSync(dup, 'x')
  const bare = await env.run(execOf('bash', env.workspace, { command: 'rm dup.txt dup.txt' }), async () => { throw new Error('ran') })
  assert.equal(bare.isError, true)
})

test('approval lists only paths outside the primary root and allows full access', async t => {
  const extra = mkdtempSync(join(tmpdir(), 'ds-bot-extra-'))
  t.after(() => rmSync(extra, { recursive: true, force: true, maxRetries: 5 }))
  const env = harness({ extras: [extra] })
  t.after(env.stop)
  const inside = join(env.workspace, 'in.txt')
  const outside = join(extra, 'out.txt')
  writeFileSync(inside, 'in')
  writeFileSync(outside, 'out')
  const command = `rm ${inside.replace(/\\/g, '/')} ${outside.replace(/\\/g, '/')}`
  const result = await env.run(execOf('bash', env.workspace, { command }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(inside), false)
  assert.equal(existsSync(outside), false)
  assert.equal(env.asked.length, 1)
  assert.deepEqual(env.asked[0].evidence.paths, [outside])
  assert.equal(env.asked[0].request.reason.includes(inside), false)
  assert.equal(env.asked[0].request.reason.includes(outside), true)
  assert.deepEqual(env.asked[0].options, { allowFullAccess: true })
})

test('a stale session header cwd is not the primary root when the workspace or a local agent folder is', async t => {
  let root
  const env = harness({ sandboxPolicy: { resolve: () => ({ workspaceRoot: root }) } })
  t.after(env.stop)
  root = env.workspace
  const team = join(env.home, 'team')
  mkdirSync(team)
  const old = join(team, 'old.txt')
  const notes = join(env.workspace, 'notes.txt')
  writeFileSync(old, 'old')
  writeFileSync(notes, 'hello')
  const moved = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }, team), async () => { throw new Error('ran') })
  assert.equal(moved.isError, false)
  assert.equal(env.asked.length, 0)
  assert.equal(existsSync(notes), false)
  const refused = await env.run(execOf('bash', env.workspace, { command: `rm ${old.replace(/\\/g, '/')}` }, team), async () => { throw new Error('ran') })
  assert.equal(refused.isError, true)
  assert.equal(readFileSync(old, 'utf8'), 'old')
  const local = harness({ home: env.home, localAgent: true })
  writeFileSync(notes, 'hello')
  const localMoved = await local.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }, team), async () => { throw new Error('ran') })
  assert.equal(localMoved.isError, false)
  assert.equal(local.asked.length, 0)
  const localRefused = await local.run(execOf('bash', env.workspace, { command: `rm ${old.replace(/\\/g, '/')}` }, team), async () => { throw new Error('ran') })
  assert.equal(localRefused.isError, true)
  assert.equal(readFileSync(old, 'utf8'), 'old')
})
