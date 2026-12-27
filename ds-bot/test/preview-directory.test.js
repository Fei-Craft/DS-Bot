import assert from 'node:assert/strict'
import { test } from 'node:test'
import { link, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'
import { stagePlugin } from '../src/host/plugins/managed-snapshot.js'

async function fixture(t, version = '1.1.0') {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'preview-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'demo')
  await mkdir(root)
  await writeFile(join(root, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/' + version + '/plugin.schema.json', name: 'demo',
  }))
  return root
}

for (const version of ['1.0.0', '1.1.0']) {
  test(version + ' previews skills alone and fingerprints adjacent resources', async t => {
    const root = await fixture(t, version)
    const dir = join(root, 'skills', 'demo')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: demo\ndescription: Demo skill\n---\n')
    const asset = join(dir, 'resource')
    await writeFile(asset, 'first')
    const preview = await previewPluginDirectory(root)
    assert.equal(preview.sourceCandidate, root)
    assert.deepEqual(preview.components, [{ type: 'skill', id: 'demo', dependencies: [] }])
    assert.deepEqual(await previewPluginDirectory(root), preview)
    await writeFile(asset, 'other')
    assert.notEqual((await previewPluginDirectory(root)).fingerprint, preview.fingerprint)
  })
}

test('executable bit changes the fingerprint and matches staged snapshot mode', { skip: process.platform === 'win32' }, async t => {
  const { chmod } = await import('node:fs/promises')
  const root = await fixture(t)
  const program = join(root, 'server')
  await writeFile(program, '#!/bin/sh\n')
  await chmod(program, 0o600)
  const plain = (await previewPluginDirectory(root)).fingerprint
  await chmod(program, 0o700)
  const executable = (await previewPluginDirectory(root)).fingerprint
  assert.notEqual(executable, plain)
  const snapshot = join(dirname(root), 'snapshot')
  await mkdir(snapshot)
  await stagePlugin(root, snapshot)
  assert.equal((await previewPluginDirectory(snapshot)).fingerprint, executable)
})

test('preview and snapshot agree on filenames containing control characters', async t => {
  const root = await fixture(t)
  const snapshot = join(dirname(root), 'snapshot')
  await mkdir(snapshot)
  for (const code of process.platform === 'win32' ? [0x7f, 0x85] : [0x1f, 0x7f, 0x85]) {
    const path = join(root, 'entry' + String.fromCharCode(code))
    await writeFile(path, '')
    await assert.rejects(previewPluginDirectory(root), /Invalid plugin path/)
    await assert.rejects(stagePlugin(root, snapshot), /Invalid plugin path/)
    await rm(path)
    await rm(snapshot, { recursive: true })
    await mkdir(snapshot)
  }
  await writeFile(join(root, 'entryé'), '')
  await previewPluginDirectory(root)
  await stagePlugin(root, snapshot)
})

test('hooks alone give an empty preview, malformed root rejects the package', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'hooks.json'), 'not parsed')
  const result = await previewPluginDirectory(root)
  assert.deepEqual(result.components, [])
  assert.deepEqual(result.diagnostics, ['Skipped unsupported hooks.json', 'No usable components'])
  await writeFile(join(root, 'plugin.json'), '{}')
  await assert.rejects(previewPluginDirectory(root), /schema/)
})

test('preview resolves an ancestor alias but refuses a linked plugin root', async t => {
  const root = await fixture(t)
  const parent = join(dirname(root), 'alias')
  await symlink(dirname(root), parent, 'junction')
  assert.deepEqual(await previewPluginDirectory(join(parent, 'demo')), await previewPluginDirectory(root))
  const linkedRoot = join(parent, 'root-link')
  await symlink(root, linkedRoot, 'junction')
  await assert.rejects(previewPluginDirectory(linkedRoot), /links/)
})

test('rejects linked files, directory junctions and non-local inputs', async t => {
  const root = await fixture(t)
  const external = await fixture(t)
  await symlink(external, join(root, 'skills'), 'junction')
  await assert.rejects(previewPluginDirectory(root), /links/)
  await assert.rejects(previewPluginDirectory(join(root, 'skills')), /links/)
  await link(join(external, 'plugin.json'), join(root, 'asset'))
  await assert.rejects(previewPluginDirectory(root), /links/)
  for (const path of ['.', '//server/share', '']) await assert.rejects(previewPluginDirectory(path), /local/)
})

test('limits manifest size, attachment size, aggregate bytes and entry count', async t => {
  const root = await fixture(t)
  await truncate(join(root, 'plugin.json'), 1024 ** 2 + 1)
  await assert.rejects(previewPluginDirectory(root), /size limit/)
  const assets = await fixture(t)
  for (let i = 0; i < 9; i++) {
    const path = join(assets, String(i))
    await writeFile(path, '')
    await truncate(path, 8 * 1024 ** 2 + (i ? 0 : 1))
    if (!i) {
      await assert.rejects(previewPluginDirectory(assets), /size limit/)
      await truncate(path, 8 * 1024 ** 2)
    }
  }
  await assert.rejects(previewPluginDirectory(assets), /size limit/)
  for (let i = 0; i < 2048; i++) await writeFile(join(assets, 'item-' + i), '')
  await assert.rejects(previewPluginDirectory(assets), /Too many/)
})
