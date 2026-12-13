import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { parse } from 'yaml'
import { appImageSandboxPatch } from '../src/appimage-sandbox.mjs'

const local = { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local' }
const nodePath = 'resources/primary-runtime/dependencies/node/bin/node'

test('probe the PATH runner, preserve command arguments and retire stale overlays', { skip: process.platform !== 'linux' }, t => {
  const dir = mkdtempSync('/tmp/appimage runner ')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const profile = { dir: join(dir, 'ds-bot'), layers: [], patches: [{ insert: [local] }] }
  const bash = join(dir, 'bash')
  const bwrap = join(dir, 'bwrap')
  const log = join(dir, 'args')
  symlinkSync(spawnSync('bash', ['-pc', 'printf %s "$BASH"'], { encoding: 'utf8' }).stdout, bash)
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
    assert.equal(program, bash)
    assert.equal(prefix.at(-2), bwrap)
    const run = options => {
      const result = spawnSync(program, [...prefix, ...options, ...command], { encoding: 'utf8', env: { PATH: dir } })
      assert.equal(result.status, 0, result.stderr)
      return args()
    }
    const workspace = ['--bind', '/work', '/work']
    assert.deepEqual(run(['--tmpfs', '/tmp', ...workspace]), ['--tmpfs', '/tmp', ...bind, ...workspace, ...command])
    assert.deepEqual(run([]), command)
  }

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
})

test('AppImage Node runs read-only alongside a writable workspace and private tmp', { skip: process.platform !== 'linux' }, async t => {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  if (spawnSync('bwrap', [...args, '--', 'true']).status !== 0) return t.skip('bwrap unavailable')
  const temp = prefix => {
    const dir = mkdtempSync('/tmp/' + prefix)
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    return dir
  }
  const parent = temp('private tmp ')
  const home = temp('appimage-home-')
  const workspace = temp('sandbox workspace ')
  const profile = { dir: join(home, 'ds-bot'), layers: [], patches: [{ insert: [local] }] }
  for (const mount of [temp('.mount_DS-Bot'), join(parent, '.mount_DS-Bot123'), temp('appimage_extracted_')]) {
    const node = join(mount, nodePath)
    assert.deepEqual(appImageSandboxPatch(profile, node), [])
    mkdirSync(dirname(node), { recursive: true })
    copyFileSync(process.execPath, node)
    const [file] = appImageSandboxPatch(profile, node)
    const [{ config }] = parse(readFileSync(file, 'utf8'))
    const { Context } = await import('@deepseek-ai/cordis')
    const { LocalSandboxProvider } = await import('@deepseek-ai/dsh-sandbox-local')
    const provider = new LocalSandboxProvider(new Context(), { probeTimeoutMs: 5000, ...config })
    const run = async (mode, ...command) => {
      const { argv } = await provider.confine(command, { mode, workspaceRoot: workspace })
      return spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' })
    }
    const result = await run('workspace-write', node, '-e', `
      const fs = require('node:fs')
      const assert = require('node:assert/strict')
      assert.equal(fs.existsSync(process.argv[1]), false)
      assert.throws(() => fs.writeFileSync(process.execPath + '.test', ''), { code: 'EROFS' })
      fs.writeFileSync(process.argv[2], 'ok')
    `, home, join(workspace, 'result'))
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(join(workspace, 'result')))
    assert.equal((await run('read-only', '/bin/echo', '--tmpfs', '/tmp')).stdout, '--tmpfs /tmp\n')
  }
})
