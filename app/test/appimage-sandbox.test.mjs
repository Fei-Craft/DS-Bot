import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { parse } from 'yaml'
import { appImageSandboxPatch } from '../src/appimage-sandbox.mjs'

const local = { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local' }
const nodePath = 'resources/primary-runtime/dependencies/node/bin/node'

function isolateDshHome(t, dir) {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  })
}

test('probe the PATH runner, preserve command arguments and retire stale overlays', { skip: process.platform !== 'linux' }, t => {
  const dir = mkdtempSync('/tmp/appimage runner ')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = join(dir, 'dsh-home')
  mkdirSync(dshHome)
  isolateDshHome(t, dshHome)
  const homePatchFile = join(dshHome, 'cordis.patch.yml')
  const profile = { dir: join(dir, 'ds-bot'), layers: [], patches: [{ insert: [local] }] }
  const bwrap = join(dir, 'bwrap')
  const log = join(dir, 'args')
  writeFileSync(bwrap, `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)))
`, { mode: 0o755 })
  const args = () => JSON.parse(readFileSync(log, 'utf8'))
  const file = join(dir, 'appimage-sandbox.patch.yml')
  const command = ['--', 'echo', '--tmpfs', '/tmp', 'two words', '']
  for (const mount of ['/tmp/.mount_DS-Bot123', '/tmp/user/42/.mount_DS-Bot123', '/tmp/appimage_extracted_abc']) {
    const node = join(mount, nodePath)
    assert.deepEqual(appImageSandboxPatch(profile, node, dir), [file])
    const bind = ['--ro-bind', mount, mount]
    assert.deepEqual(args().slice(-8), ['--tmpfs', '/tmp', ...bind, '--', node, '-v'])
    const [{ config }] = parse(readFileSync(file, 'utf8'))
    const [program, ...prefix] = config.runnerCommand
    assert.equal(program, '/bin/sh')
    assert.equal(prefix.at(-2), bwrap)
    const run = options => {
      const result = spawnSync(program, [...prefix, ...options, ...command], { encoding: 'utf8', env: { PATH: dir } })
      assert.equal(result.status, 0, result.stderr)
      return args()
    }
    const workspace = ['--bind', '/work', '/work']
    assert.deepEqual(run(['--tmpfs', '/tmp', ...workspace]), ['--tmpfs', '/tmp', ...workspace, ...bind, ...command])
    assert.deepEqual(run([]), command)
  }

  const warn = t.mock.method(console, 'warn', () => {})
  const node = join('/tmp/.mount_DS-Bot123', nodePath)
  const custom = { ...profile, patches: [{ insert: [{ ...local, config: { runnerCommand: ['custom'] } }] }] }
  for (const [current, executable, path = dir] of [
    [profile, join('/opt/DS Bot', nodePath)],
    [profile, join('/tmp', nodePath)],
    [custom, node],
    [profile, node, ''],
  ]) {
    writeFileSync(file, 'stale')
    assert.deepEqual(appImageSandboxPatch(current, executable, path), [])
    assert.equal(existsSync(file), false)
  }
  writeFileSync(file, 'stale')
  writeFileSync(bwrap, `#!${process.execPath}\nprocess.exit(1)\n`)
  assert.deepEqual(appImageSandboxPatch(profile, node, dir), [])
  assert.equal(existsSync(file), false)
  assert.equal(warn.mock.callCount(), 0)

  // Native read-only bwrap works but running the bundled Node fails.
  writeFileSync(bwrap, `#!${process.execPath}\nprocess.exit(process.argv.at(-1) === 'true' ? 0 : 1)\n`)
  assert.deepEqual(appImageSandboxPatch(profile, node, dir), [])
  assert.equal(warn.mock.callCount(), 1)
  assert.match(warn.mock.calls[0].arguments[0], /workspace-write/)

  const marker = join(dir, 'first-probe')
  writeFileSync(bwrap, `#!${process.execPath}
const fs = require('node:fs')
const marker = ${JSON.stringify(marker)}
if (!fs.existsSync(marker)) {
  fs.writeFileSync(marker, '')
  process.exit(1)
}
`)
  assert.deepEqual(appImageSandboxPatch(profile, node, dir), [file])
  assert.equal(warn.mock.callCount(), 1)

  // First probe timing out should not starve the native check or retry.
  const slow = { ...profile, patches: [{ insert: [{ ...local, config: { probeTimeoutMs: 400 } }] }] }
  const timeoutMarker = join(dir, 'first-timeout')
  writeFileSync(bwrap, `#!${process.execPath}
const fs = require('node:fs')
const marker = ${JSON.stringify(timeoutMarker)}
if (!fs.existsSync(marker)) {
  fs.writeFileSync(marker, '')
  setTimeout(() => {}, 5000)
}
`)
  assert.deepEqual(appImageSandboxPatch(slow, node, dir), [file])
  assert.equal(warn.mock.callCount(), 1)

  // Repeated timeouts warn and retire the stale overlay instead of failing silently.
  writeFileSync(file, 'stale')
  writeFileSync(bwrap, `#!${process.execPath}\nsetTimeout(() => {}, 5000)\n`)
  assert.deepEqual(appImageSandboxPatch(slow, node, dir), [])
  assert.equal(existsSync(file), false)
  assert.equal(warn.mock.callCount(), 2)
  assert.match(warn.mock.calls[1].arguments[0], /workspace-write/)

  // Machine-level $DSH_HOME/cordis.patch.yml takes precedence over profile patches.
  writeFileSync(bwrap, `#!${process.execPath}\nprocess.exit(0)\n`)
  for (const patchYaml of [
    '- id: sandbox\n  config:\n    runnerCommand:\n      - /opt/hardened-runner\n    runnerFailureSignatures:\n      - "hardened: "\n',
    '- id: sandbox\n  config:\n    runnerCommand: !!js "[\'/opt/hardened-runner\']"\n',
    '- id: sandbox\n  disabled: true\n',
  ]) {
    writeFileSync(homePatchFile, patchYaml)
    writeFileSync(file, 'stale')
    assert.deepEqual(appImageSandboxPatch(profile, node, dir), [])
    assert.equal(existsSync(file), false)
  }

  // Machine-level probeTimeoutMs is honored and preserved without a custom runner.
  writeFileSync(homePatchFile, '- id: sandbox\n  config:\n    probeTimeoutMs: 400\n')
  const homeTimeoutMarker = join(dir, 'home-first-timeout')
  writeFileSync(bwrap, `#!${process.execPath}
const fs = require('node:fs')
const marker = ${JSON.stringify(homeTimeoutMarker)}
if (!fs.existsSync(marker)) {
  fs.writeFileSync(marker, '')
  setTimeout(() => {}, 5000)
}
`)
  assert.deepEqual(appImageSandboxPatch(profile, node, dir), [file])
  assert.equal(parse(readFileSync(file, 'utf8'))[0].config.probeTimeoutMs, 400)
  assert.equal(warn.mock.callCount(), 2)

  // Home patch clearing a profile-level runnerCommand wins, matching DSH boot order.
  assert.deepEqual(appImageSandboxPatch(custom, node, dir), [file])
  assert.equal(parse(readFileSync(file, 'utf8'))[0].config.probeTimeoutMs, 400)
  rmSync(homePatchFile, { force: true })
})

test('AppImage Node runs read-only alongside a writable workspace and private tmp', { skip: process.platform !== 'linux' }, async t => {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  const probe = spawnSync('bwrap', [...args, '--', 'true'], { encoding: 'utf8' })
  if (probe.status !== 0) {
    if (process.env.DS_BOT_REQUIRE_BWRAP_TEST === '1') {
      assert.fail(`bwrap unavailable (status=${probe.status}, error=${probe.error?.message ?? 'none'}, stderr=${probe.stderr?.trim() ?? ''})`)
    }
    return t.skip('bwrap unavailable')
  }
  const temp = prefix => {
    const dir = mkdtempSync('/tmp/' + prefix)
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    return dir
  }
  const parent = temp('private tmp ')
  const home = temp('appimage-home-')
  isolateDshHome(t, home)
  const workspace = temp('sandbox workspace ')
  const profileDir = join(home, 'profiles', 'ds-bot')
  mkdirSync(dirname(profileDir), { recursive: true })
  const profile = { dir: profileDir, layers: [], patches: [{ insert: [local] }] }
  let lastFile
  for (const mount of [temp('.mount_DS-Bot'), join(parent, '.mount_DS-Bot123'), join(parent, 'appimage_extracted_test')]) {
    const node = join(mount, nodePath)
    mkdirSync(dirname(node), { recursive: true })
    copyFileSync(process.execPath, node)
    const [file] = appImageSandboxPatch(profile, node)
    assert.ok(file, 'expected appimage-sandbox.patch.yml to be written')
    lastFile = file
    const [{ config }] = parse(readFileSync(file, 'utf8'))
    const { Context } = await import('@deepseek-ai/cordis')
    const { LocalSandboxProvider } = await import('@deepseek-ai/dsh-sandbox-local')
    const provider = new LocalSandboxProvider(new Context(), { probeTimeoutMs: 5000, ...config })
    const run = async (policy, ...command) => {
      const { argv } = await provider.confine(command, policy)
      return spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', env: { PATH: '' } })
    }
    for (const policy of [
      { workspaceRoot: workspace },
      { workspaceRoot: parent },
      { workspaceRoot: workspace, additionalWritableRoots: [parent] },
    ]) {
      const result = await run({ mode: 'workspace-write', ...policy }, node, '-e', `
        const fs = require('node:fs')
        const assert = require('node:assert/strict')
        assert.equal(fs.existsSync(process.argv[1]), false)
        assert.throws(() => fs.writeFileSync(process.execPath + '.test', ''), { code: 'EROFS' })
        fs.writeFileSync(process.argv[2], 'ok')
      `, home, join(policy.workspaceRoot, 'result'))
      assert.equal(result.status, 0, result.stderr)
      assert.ok(existsSync(join(policy.workspaceRoot, 'result')))
    }
    const readOnly = await run({ mode: 'read-only', workspaceRoot: workspace }, '/bin/echo', '--tmpfs', '/tmp')
    assert.equal(readOnly.stdout, '--tmpfs /tmp\n')
  }
  writeFileSync(
    join(home, 'cordis.patch.yml'),
    '- id: sandbox\n  config:\n    runnerCommand:\n      - /opt/hardened-runner\n    runnerFailureSignatures:\n      - "hardened: "\n',
  )
  assert.deepEqual(appImageSandboxPatch(profile, join(parent, '.mount_DS-Bot123', nodePath)), [])
  assert.equal(existsSync(lastFile), false)
})
