import { constants } from 'node:fs'
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { checkField, inherited } from './managed-mcp-fields.js'
import { previewPluginDirectory } from './preview-directory.js'

export function assertBindingField(config, field) {
  checkField(config.transport, field)
  const names = config.transport === 'stdio' ? config.declared : Object.keys(config.headers)
  if (names.some(key => key.toLowerCase() === field.toLowerCase())) {
    throw new Error('Conflicting MCP binding')
  }
}

async function checkedPath(path, directory) {
  const actual = await realpath(path)
  const info = await stat(actual)
  if (relative(path, actual) || !(directory ? info.isDirectory() : info.isFile())) throw new Error('Unsafe MCP path')
  return actual
}

async function checkedDataDirectory(path) {
  path = resolve(path)
  const parent = await realpath(dirname(path))
  const leaf = join(parent, basename(path))
  if (!(await lstat(leaf)).isDirectory()) throw new Error('Unsafe MCP path')
  return checkedPath(leaf, true)
}

async function executable(root, command) {
  // Preview admits only safe ./ paths present in the snapshot or a bare name.
  const windows = process.platform === 'win32'
  if (command.startsWith('./')) {
    const path = await checkedPath(join(root, command), false)
    if (windows && !/\.(exe|com)$/i.test(path)) throw new Error('MCP requires a native executable')
    await access(path, constants.X_OK)
    return path
  }
  const suffixes = windows && !extname(command) ? ['.exe', '.com'] : ['']
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue
    for (const suffix of suffixes) {
      try {
        const path = await realpath(join(dir, command + suffix))
        if (windows && !/\.(exe|com)$/i.test(path)) continue
        await access(path, constants.X_OK)
        if ((await stat(path)).isFile()) return path
      } catch { /* Continue searching PATH. */ }
    }
  }
  throw new Error('MCP executable unavailable')
}

export async function resolveManagedMcp({ component, directory, revision, canonicalSourcePath, mcpServer }, dataDirectory) {
  if (component.type !== 'mcp') throw new Error('Expected MCP component')
  // Reuse the verified preview/MCP entry from store.resolveComponent() to avoid
  // walking and hashing the snapshot directory twice per authorization check.
  let server = mcpServer
  let root = canonicalSourcePath
  if (!server || !root) {
    const preview = await previewPluginDirectory(directory, undefined, (id, entry) => {
      if (id === component.id) server = entry
    })
    if (preview.fingerprint !== revision || !server) throw new Error('MCP component changed or unavailable')
    root = preview.canonicalSourcePath
  }
  const { type: transport, headers = {} } = server
  if (transport === 'streamable-http') {
    return { transport, url: server.url, headers }
  }
  if (!isAbsolute(dataDirectory)) throw new Error('Expected absolute MCP data directory')
  const data = await checkedDataDirectory(dataDirectory)
  const expand = value => value.replace(/\$\{PLUGIN_(ROOT|DATA)\}/gu, (_, name) => name === 'ROOT' ? root : data)
  const cwd = server.cwd ?? './'
  const working = await checkedPath(cwd.startsWith('./') ? join(root, cwd) : expand(cwd), true)
  const command = await executable(root, server.command)
  // DSH merges its parent environment first. Shadow every other ambient name, including unknown ones.
  const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key, inherited.test(key) ? value : '']))
  for (const [key, value] of Object.entries(server.env ?? {})) env[key] = expand(value)
  env.PLUGIN_ROOT = root
  env.PLUGIN_DATA = data
  return { transport, command, declared: Object.keys(server.env ?? {}), args: (server.args ?? []).map(expand), cwd: working, env }
}
