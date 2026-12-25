import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { resolveManagedMcp } from '../src/host/plugins/managed-mcp-config.js'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'

async function fixture(t) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed path '))
  const directory = join(home, 'kit')
  const data = join(home, 'data')
  const previous = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT }
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(home, { recursive: true, force: true })
  })
  await mkdir(directory)
  await mkdir(data)
  process.env.PATH = home
  const schema = 'https://agent-plugins.org/schemas/1.1.0/'
  await writeFile(join(directory, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  async function resolve(command, args = []) {
    const demo = { type: 'stdio', command, args }
    await writeFile(join(directory, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json', mcpServers: { demo } }))
    const { fingerprint: revision } = await previewPluginDirectory(directory)
    return resolveManagedMcp({ component: { type: 'mcp', id: 'demo' }, directory, revision }, data)
  }
  return { home, resolve }
}

test('managed stdio finds node with a sparse desktop PATH and passes the same search path to children', async t => {
  const { home, resolve } = await fixture(t)
  const { command, env } = await resolve('node')
  assert.equal(env.PATH.split(delimiter)[0], home)
  assert.match(command, /[/\\]node(?:\.exe)?$/i)
  assert.ok(env.PATH.split(delimiter).includes(dirname(process.execPath)))
  if (process.platform === 'win32') assert.equal(env.Path, env.PATH)
})

test('managed Windows shims follow PATHEXT and preserve literal arguments', { skip: process.platform !== 'win32' }, async t => {
  const { home, resolve } = await fixture(t)
  await writeFile(join(home, 'demo.exe'), '')
  await writeFile(join(home, 'argv.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)))')
  for (const ext of ['cmd', 'bat']) {
    await writeFile(join(home, `demo.${ext}`), '@node "%~dp0argv.cjs" %*\r\n')
    process.env.PATHEXT = `.${ext};.EXE`
    const args = ['two words', 'a&b', '', 'C:\\', '--flag', 'folder name\\\\', 'last']
    const { command, batch, env, cwd } = await resolve('demo', args)
    assert.equal(command.toLowerCase(), join(home, `demo.${ext}`).toLowerCase())
    const output = execFileSync(batch.command, batch.args, { cwd, env, windowsVerbatimArguments: true, encoding: 'utf8' })
    assert.deepEqual(JSON.parse(output), args)
  }
  for (const arg of ['a"b', '%PATH%', '!PATH!', 'a\nb']) {
    await assert.rejects(resolve('demo', [arg]), /Unsafe MCP batch argument/)
  }
})
