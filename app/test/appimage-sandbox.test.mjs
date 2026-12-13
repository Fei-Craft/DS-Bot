import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { parse } from 'yaml'
import { appImageSandboxPatch } from '../src/appimage-sandbox.mjs'

const local = { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local' }
const nodePath = 'resources/primary-runtime/dependencies/node/bin/node'

test('leave unpacked installs and custom runners alone', () => {
  assert.deepEqual(appImageSandboxPatch({}, join('/opt/DS Bot', nodePath)), [])
  const profile = { layers: [], patches: [{ insert: [{ ...local, config: { runnerCommand: ['custom'] } }] }] }
  assert.deepEqual(appImageSandboxPatch(profile, join('/tmp/.mount_DS-Bot123456', nodePath)), [])
})

test('AppImage Node runs read-only alongside a writable workspace and private tmp', { skip: process.platform !== 'linux' }, async t => {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  if (spawnSync('/usr/bin/bwrap', [...args, '--', 'true']).status !== 0) return t.skip('bwrap unavailable')
  const temp = prefix => {
    const dir = mkdtempSync('/tmp/' + prefix)
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    return dir
  }
  const mount = temp('.mount_DS-Bot')
  const home = temp('appimage-home-')
  const workspace = temp('sandbox workspace ')
  const node = join(mount, nodePath)
  const profile = { dir: join(home, 'ds-bot'), layers: [], patches: [{ insert: [local] }] }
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
})
