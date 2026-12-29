import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { assertBindingField, resolveManagedMcp } from '../src/host/plugins/managed-mcp-config.js'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'

async function fixture(t, server) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-mcp-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const directory = join(home, 'kit-${PLUGIN_DATA}')
  const data = join(home, 'data')
  await mkdir(directory)
  await mkdir(data)
  const schema = 'https://agent-plugins.org/schemas/1.1.0/'
  await writeFile(join(directory, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  await writeFile(join(directory, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json', mcpServers: { demo: server } }))
  await writeFile(join(directory, 'demo.exe'), '', { mode: 0o700 })
  const { fingerprint: revision, components } = await previewPluginDirectory(directory)
  const resolved = { component: { type: 'mcp', id: 'demo' }, directory, revision }
  return { home, directory, data, components, resolve: (dataDirectory = data) => resolveManagedMcp(resolved, dataDirectory) }
}

test('managed stdio keeps argv separate, expands once and shadows ambient authority', async t => {
  const { directory, data, resolve } = await fixture(t, {
    type: 'stdio', command: './demo.exe', args: ['${PLUGIN_ROOT}', 'two words', '${HOME}', '$DSH_SECRET_EXAMPLE'],
    env: { OUTPUT: '${PLUGIN_DATA}/file' },
  })
  const key = 'MCP_FIXTURE_' + process.pid
  process.env[key] = 'ambient'
  t.after(() => { delete process.env[key] })
  const config = await resolve()
  assert.equal(config.command, join(directory, 'demo.exe'))
  assert.equal(config.cwd, directory)
  assert.deepEqual(config.args, [directory, 'two words', '${HOME}', '$DSH_SECRET_EXAMPLE'])
  assert.equal(config.env.PLUGIN_ROOT, directory)
  assert.equal(config.env.PLUGIN_DATA, data)
  assert.equal(config.env.OUTPUT, data + '/file')
  assert.equal(config.env[key], '')
  assertBindingField(config, 'SERVICE_TOKEN')
  for (const name of ['Path', 'plugin_data', 'NODE_OPTIONS', 'DSH_HOME', 'OUTPUT', 'A=B', '__proto__']) {
    assert.throws(() => assertBindingField(config, name))
  }
  await writeFile(join(directory, 'demo.exe'), 'changed')
  await assert.rejects(resolve())
})

test('bare command resolves on host PATH and data cwd cannot follow a junction', async t => {
  const { directory, data, resolve } = await fixture(t, { type: 'stdio', command: 'node', cwd: '${PLUGIN_DATA}/work' })
  const work = join(data, 'work')
  await mkdir(work)
  const config = await resolve()
  assert.equal(config.cwd, work)
  assert.match(config.command, /[/\\]node(?:\.exe)?$/i)
  await rm(work, { recursive: true })
  await symlink(directory, work, 'junction')
  await assert.rejects(resolve())
})

test('managed data directories accept aliases above the data leaf without following links inside it', async t => {
  const { home, data, resolve } = await fixture(t, {
    type: 'stdio', command: 'node', cwd: '${PLUGIN_DATA}/work/inner',
  })
  const alias = join(home, 'home-link')
  const work = join(data, 'work')
  await symlink(home, alias, 'junction')
  const aliasedData = join(alias, 'data')
  await mkdir(join(work, 'inner'), { recursive: true })
  const config = await resolve(aliasedData)
  assert.equal(config.cwd, join(work, 'inner'))
  assert.equal(config.env.PLUGIN_DATA, data)
  await symlink(data, join(home, 'data-link'), 'junction')
  await assert.rejects(resolve(join(home, 'data-link')), /Unsafe MCP path/)
  await rm(work, { recursive: true })
  const other = join(home, 'other')
  await mkdir(join(other, 'inner'), { recursive: true })
  await symlink(other, work, 'junction')
  await assert.rejects(resolve(aliasedData), /Unsafe MCP path/)
})

test('binding ignores masked ambient names but not empty manifest declarations', async t => {
  const key = 'mcp_fixture_' + process.pid
  process.env[key] = 'ambient'
  t.after(() => { delete process.env[key] })
  const { resolve } = await fixture(t, {
    type: 'stdio', command: './demo.exe', env: { OUTPUT: '' },
  })
  const config = await resolve()
  assert.equal(config.env[key], '')
  assertBindingField(config, key.toUpperCase())
  assert.throws(() => assertBindingField(config, 'OUTPUT'), /Conflicting MCP binding/)
  assert.throws(() => assertBindingField(config, 'output'), /Conflicting MCP binding/)
})

test('unsafe declarations and unsupported transports never yield launch configs', async t => {
  for (const server of [
    { type: 'stdio', command: './demo.exe', env: { LD_PRELOAD: 'lib' } },
    { type: 'stdio', command: './demo.exe', env: { PlUgIn_RoOt: 'other' } },
    { type: 'sse', url: 'https://example.org/' },
    { type: 'streamable-http', url: 'https://example.org/', headers: { Host: 'other' } },
    { type: 'stdio', command: './demo.exe', env: { SERVICE_TOKEN: 'example' } },
    { type: 'stdio', command: './demo.exe', env: { Mode: '', MODE: '' } },
    { type: 'streamable-http', url: 'https://example.org/', headers: { 'Mcp-Session-Id': 'example' } },
  ]) {
    const { components, resolve } = await fixture(t, server)
    assert.deepEqual(components, [])
    await assert.rejects(resolve())
  }
})

test('HTTP keeps placeholders literal and protects routing and existing headers during binding', async t => {
  const url = 'https://example.org/${PLUGIN_ROOT}?mode=read%2Fwrite'
  const headers = { 'X-Mode': '${PLUGIN_DATA}' }
  const { resolve, components } = await fixture(t, { type: 'streamable-http', url, headers })
  assert.deepEqual(components, [{ type: 'mcp', id: 'demo', transport: 'streamable-http', target: url, dependencies: [] }])
  const config = await resolve()
  assert.deepEqual(config, { transport: 'streamable-http', url, headers })
  assertBindingField(config, 'Authorization')
  for (const name of ['Host', 'proxy-authorization', 'Content-Length', 'x-mode', 'bad header', 'Mcp-Session-Id']) {
    assert.throws(() => assertBindingField(config, name))
  }
})

test('canonical package root is used through a linked ancestor only', async t => {
  const { home, directory, data } = await fixture(t, { type: 'stdio', command: './demo.exe', args: ['${PLUGIN_ROOT}'] })
  const alias = join(home, 'alias')
  await symlink(home, alias, 'junction')
  const linked = join(alias, 'kit-${PLUGIN_DATA}')
  const { fingerprint: revision } = await previewPluginDirectory(linked)
  const config = await resolveManagedMcp({ directory: linked, component: { type: 'mcp', id: 'demo' }, revision }, data)
  assert.equal(config.command, join(directory, 'demo.exe'))
  assert.equal(config.cwd, directory)
  assert.deepEqual(config.args, [directory])
  assert.equal(config.env.PLUGIN_ROOT, directory)
})
