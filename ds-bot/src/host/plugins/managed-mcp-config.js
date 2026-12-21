import { constants } from 'node:fs'
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { validateHeaderName } from 'node:http'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { SENSITIVE_ENV_PATTERN } from './env.js'
import { previewPluginDirectory } from './preview-directory.js'

const inherited = /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|TEMP|TMP|TMPDIR|LANG|LC_ALL|LC_CTYPE)$/i
const reserved = /^(?:PLUGIN_ROOT$|PLUGIN_DATA$|DSH(?:_|$)|DS_BOT(?:_|$)|NODE_|LD_|DYLD_|ELECTRON_|PYTHON|NPM_|BASH_ENV$|ENV$|COMSPEC$|SHELL$|HOME$|USERPROFILE$|SSH_|KUBECONFIG$|DOCKER_|GPG_|(?:HTTP|HTTPS|ALL|NO)_PROXY$)/i
const controlled = /^(?:host|connection|keep-alive|content-length|transfer-encoding|upgrade|te|trailer|expect|origin|referer|accept|content-type|mcp-session-id|mcp-protocol-version|last-event-id|forwarded|via|proxy-.*|sec-.*|x-forwarded-.*)$/i

function checkField(transport, field) {
  if (typeof field !== 'string' || Object.hasOwn(Object.prototype, field) || field === 'prototype') throw new Error('Invalid MCP field')
  if (transport === 'stdio') {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(field) || reserved.test(field) || inherited.test(field)) throw new Error('Unsafe MCP environment name')
  } else if (transport === 'streamable-http') {
    validateHeaderName(field)
    if (controlled.test(field)) throw new Error('Unsafe MCP header')
  } else throw new Error('Unsupported MCP transport')
}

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

export async function resolveManagedMcp({ component, directory, revision }, dataDirectory) {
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
  const data = await checkedDataDirectory(dataDirectory)
  const expand = value => {
    if (value.includes('\0')) throw new Error('Invalid MCP value')
    return value.replace(/\$\{PLUGIN_(ROOT|DATA)\}/gu, (_, name) => name === 'ROOT' ? root : data)
  }
  const cwd = server.cwd ?? './'
  const working = await checkedPath(cwd.startsWith('./') ? join(root, cwd) : expand(cwd), true)
  const command = await executable(root, server.command)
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
  return { transport, command, declared: Object.keys(server.env ?? {}), args: (server.args ?? []).map(expand), cwd: working, env }
}
