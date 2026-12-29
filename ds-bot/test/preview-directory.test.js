import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmod, link, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { previewPluginDirectory, readEntry } from '../src/host/plugins/preview-directory.js'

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

test('preview rejects DEL and C1 control characters before staging', async t => {
  const root = await fixture(t)
  for (const name of ['file\u007f', 'file\u0085']) {
    const path = join(root, name)
    await writeFile(path, 'asset')
    await assert.rejects(previewPluginDirectory(root), { code: 'bot/invalid', message: 'Invalid plugin path' })
    await rm(path)
  }
})

test('hooks alone give an empty preview, malformed root rejects the package', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'hooks.json'), 'not parsed')
  const result = await previewPluginDirectory(root)
  assert.deepEqual(result.components, [])
  assert.deepEqual(result.diagnostics, ['Skipped unsupported hooks.json', 'No usable components'])
  await writeFile(join(root, 'plugin.json'), '{}')
  await assert.rejects(previewPluginDirectory(root), { code: 'bot/invalid', message: /schema/ })
})

test('previews a real plugin directory through a linked ancestor', async t => {
  const root = await fixture(t)
  const alias = join(dirname(await fixture(t)), 'alias')
  await symlink(dirname(root), alias, 'junction')
  const path = join(alias, 'demo')
  assert.deepEqual(await previewPluginDirectory(path), {
    ...await previewPluginDirectory(root), sourceCandidate: path,
  })
})

test('fingerprints the owner executable bit but not unrelated permission bits', { skip: process.platform === 'win32' }, async t => {
  const root = await fixture(t)
  const asset = join(root, 'tool')
  await writeFile(asset, 'same bytes')
  await chmod(asset, 0o600)
  const first = await previewPluginDirectory(root)
  await chmod(asset, 0o644)
  assert.equal((await previewPluginDirectory(root)).fingerprint, first.fingerprint)
  await chmod(asset, 0o744)
  assert.notEqual((await previewPluginDirectory(root)).fingerprint, first.fingerprint)
})

test('rejects linked files, directory junctions and non-local inputs', async t => {
  const root = await fixture(t)
  const external = await fixture(t)
  await symlink(external, join(root, 'skills'), 'junction')
  await assert.rejects(previewPluginDirectory(root), { code: 'bot/invalid', message: /links/ })
  await assert.rejects(previewPluginDirectory(join(root, 'skills')), { code: 'bot/invalid', message: /links/ })
  await link(join(external, 'plugin.json'), join(root, 'asset'))
  await assert.rejects(previewPluginDirectory(root), { code: 'bot/invalid', message: /links/ })
  for (const path of ['.', '//server/share', '', join(root, 'missing'), join(root, '\0')]) {
    await assert.rejects(previewPluginDirectory(path), { code: 'bot/invalid', message: /local/ })
  }
})

test('rejects DEL and C1 control characters in filenames during preview', async t => {
  for (const character of ['\u007f', '\u0085']) {
    const root = await fixture(t)
    await writeFile(join(root, 'resource' + character), 'data')
    await assert.rejects(previewPluginDirectory(root), { code: 'bot/invalid', message: 'Invalid plugin path' })
  }
})

test('readEntry maps TOCTOU symlink swaps, non-directory paths, and deletions to bot/invalid without leaking host paths', async t => {
  const root = await fixture(t)
  const target = join(root, 'plugin.json')
  const fakeExpected = { ino: 0, dev: 0, size: 1 }
  await assert.rejects(readEntry(join(root, 'vanished'), fakeExpected), error => {
    assert.equal(error.code, 'bot/invalid')
    assert.equal(error.message, 'Plugin entry changed')
    return true
  })
  const swapped = join(root, 'swapped')
  await symlink(target, swapped)
  await assert.rejects(readEntry(swapped, fakeExpected), error => {
    assert.equal(error.code, 'bot/invalid')
    assert.doesNotMatch(error.message, /swapped/)
    if (process.platform !== 'win32') assert.equal(error.message, 'Plugin links and special files are not supported')
    return true
  })
  if (process.platform !== 'win32') {
    await assert.rejects(readEntry(join(target, 'child'), fakeExpected), {
      code: 'bot/invalid',
      message: 'Plugin links and special files are not supported',
    })
  }
})

test('limits manifest size, attachment size, aggregate bytes and entry count', async t => {
  const root = await fixture(t)
  await truncate(join(root, 'plugin.json'), 1024 ** 2 + 1)
  await assert.rejects(previewPluginDirectory(root), { code: 'bot/invalid', message: /size limit/ })
  const assets = await fixture(t)
  for (let i = 0; i < 9; i++) {
    const path = join(assets, String(i))
    await writeFile(path, '')
    await truncate(path, 8 * 1024 ** 2 + (i ? 0 : 1))
    if (!i) {
      await assert.rejects(previewPluginDirectory(assets), { code: 'bot/invalid', message: /size limit/ })
      await truncate(path, 8 * 1024 ** 2)
    }
  }
  await assert.rejects(previewPluginDirectory(assets), { code: 'bot/invalid', message: /size limit/ })
  for (let i = 0; i < 2048; i++) await writeFile(join(assets, 'item-' + i), '')
  await assert.rejects(previewPluginDirectory(assets), { code: 'bot/invalid', message: /Too many/ })
})
