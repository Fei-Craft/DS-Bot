import { constants } from 'node:fs'
import { access, mkdir, realpath, stat } from 'node:fs/promises'
import { delimiter, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { SENSITIVE_ENV_PATTERN } from './env.js'
import { checkField, inherited } from './managed-mcp-fields.js'
import { previewPluginDirectory } from './preview-directory.js'
import { isManagedPath } from './managed-path.js'
import { childPathEntry, transportPathEnv } from './user-path.js'

export function assertBindingField(config, field) {
  checkField(config.transport, field)
  const fields = config.transport === 'stdio' ? config.env : config.headers
  const declared = config.transport === 'stdio' ? config.declared : Object.keys(fields)
  if (declared.some(key => key.toLowerCase() === field.toLowerCase() && (key !== field || fields[key] !== ''))) {
    throw new Error('Conflicting MCP binding')
  }
}

async function checkedPath(path, directory) {
  path = resolve(path)
  if (!await isManagedPath(path, directory)) throw new Error('Unsafe MCP path')
  return path
}

const windowsExecutable = /^\.(exe|com|cmd|bat)$/i

function batchLaunch(path, args) {
  // cmd expands percent variables even inside quotes. Keep each argument quoted through the shim.
  const line = [path, ...args].map(value => {
    if (/["%!\r\n]/u.test(value)) throw new Error('Unsafe MCP batch argument')
    // A native argv parser consumes pairs of backslashes before a closing quote.
    return `"${value.replace(/\\+$/u, '$&$&')}"`
  }).join(' ')
  const command = process.env.ComSpec || join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
  if (!isAbsolute(command)) throw new Error('Invalid MCP command interpreter')
  return { command, args: ['/d', '/v:off', '/s', '/c', `"${line}"`] }
}

async function executable(root, command, searchPath, approvedPath) {
  // Preview admits only safe ./ paths present in the snapshot or a bare name.
  const windows = process.platform === 'win32'
  if (command.startsWith('./')) {
    const path = await checkedPath(join(root, command), false)
    if (windows && !windowsExecutable.test(extname(path))) throw new Error('Unsupported MCP executable')
    await access(path, constants.X_OK)
    return path
  }
  const suffixes = windows && !windowsExecutable.test(extname(command))
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map(ext => ext.trim()).filter(ext => windowsExecutable.test(ext))
    : ['']
  for (const entry of searchPath.split(delimiter)) {
    const dir = windows ? entry.replace(/^"|"$/g, '') : entry
    if (!isAbsolute(dir)) continue
    for (const suffix of suffixes) {
      try {
        const path = await realpath(join(dir, command + suffix))
        // Login shell discovery can insert another executable ahead of a live grant.
        if (approvedPath !== undefined && path !== approvedPath) continue
        if (windows && !windowsExecutable.test(extname(path))) continue
        await access(path, constants.X_OK)
        if ((await stat(path)).isFile()) return path
      } catch { /* Continue searching PATH. */ }
    }
  }
  throw new Error('MCP executable unavailable')
}

async function dataCwd(data, cwd, mode) {
  let dir = await checkedPath(data, true)
  for (const segment of relative(data, cwd).split(sep).filter(Boolean)) {
    const next = join(dir, segment)
    try {
      await checkedPath(next, true)
    } catch (error) {
      if (error.code !== 'ENOENT' || mode === 'require') throw error
      if (mode === 'create') {
        await checkedPath(dir, true)
        try {
          await mkdir(next, { mode: 0o700 })
        } catch (failure) {
          if (failure.code !== 'EEXIST') throw failure
        }
        await checkedPath(next, true)
      }
    }
    dir = next
  }
  return dir
}

export async function prepareManagedMcpCwd(config) {
  if (config.cwdInData) await dataCwd(config.env.PLUGIN_DATA, config.cwd, 'create')
}

export async function resolveManagedMcp({ component, directory, revision }, dataDirectory, options = {}) {
  const approvedTarget = typeof options === 'string' ? options : options?.approvedTarget
  const allowMissingDataCwd = typeof options === 'object' && options?.allowMissingDataCwd === true
  if (component.type !== 'mcp') throw new Error('Expected MCP component')
  let server
  const preview = await previewPluginDirectory(directory, undefined, (id, entry) => {
    if (id === component.id) server = entry
  })
  if (preview.fingerprint !== revision || !server) throw new Error('MCP component changed or unavailable')
  const { type: transport, headers = {} } = server
  if (transport === 'streamable-http') {
    for (const key of Object.keys(headers)) checkField(transport, key)
    return { transport, url: server.url, headers }
  }
  if (!isAbsolute(dataDirectory)) throw new Error('Expected absolute MCP data directory')
  const root = preview.sourceCandidate
  const data = await checkedPath(dataDirectory, true)
  const expand = value => {
    if (value.includes('\0')) throw new Error('Invalid MCP value')
    return value.replace(/\$\{PLUGIN_(ROOT|DATA)\}/gu, (_, name) => name === 'ROOT' ? root : data)
  }
  const cwd = server.cwd ?? './'
  const cwdInData = cwd === '${PLUGIN_DATA}' || cwd.startsWith('${PLUGIN_DATA}/')
  const working = cwdInData
    ? await dataCwd(data, expand(cwd), allowMissingDataCwd ? 'validate' : 'require')
    : await checkedPath(cwd.startsWith('./') ? join(root, cwd) : expand(cwd), true)
  const { value: searchPath } = childPathEntry()
  const approvedPath = approvedTarget === undefined ? undefined : JSON.parse(approvedTarget)[0]
  const command = await executable(root, server.command, searchPath, approvedPath)
  const args = (server.args ?? []).map(expand)
  // DSH merges its parent environment first. Shadow every other ambient name, including unknown ones.
  const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key, inherited.test(key) ? value : '']))
  const names = new Set()
  for (const [key, value] of Object.entries(server.env ?? {})) {
    checkField(transport, key)
    if (SENSITIVE_ENV_PATTERN.test(key) || names.has(key.toUpperCase())) throw new Error('Unsafe MCP environment declaration')
    names.add(key.toUpperCase())
    env[key] = expand(value)
  }
  env.PLUGIN_ROOT = root
  env.PLUGIN_DATA = data
  Object.assign(env, transportPathEnv({ PATH: searchPath }))
  const config = { transport, command, declared: Object.keys(server.env ?? {}), args, cwd: working, cwdInData, env }
  // Keep the actual script as the authorization fingerprint target.
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) config.batch = batchLaunch(command, args)
  return config
}
