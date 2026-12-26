import { validateHeaderValue } from 'node:http'
import { SENSITIVE_ENV_PATTERN } from './env.js'
import { checkField } from './managed-mcp-fields.js'

const schema = (version, kind) => 'https://agent-plugins.org/schemas/' + version + '/' + kind + '.schema.json'
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const string = value => typeof value === 'string'
const strings = value => Array.isArray(value) && value.every(string)
const fields = (value, allowed) => Object.keys(value).every(key => allowed.includes(key))
const extensions = value => record(value) && Object.values(value).every(record)
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

function decode(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return ''
  }
}

function json(bytes) {
  try {
    return JSON.parse(decode(bytes))
  } catch {
    return null
  }
}

function label(key) {
  return /^[a-z0-9_.-]{1,64}$/iu.test(key) ? ' (' + key + ')' : ''
}

function manifest(bytes, diagnostics) {
  const root = json(bytes)
  if (!record(root)) throw invalid('Missing or invalid plugin.json')
  const schemaVersion = ['1.0.0', '1.1.0'].find(v => root.$schema === schema(v, 'plugin'))
  if (!schemaVersion) throw invalid('Unsupported plugin.json schema')
  const { name, version = '' } = root
  if (!string(name) || name.length > 64 || !/^[a-z0-9]/u.test(name) || /[^a-z0-9.-]|[.-]$|--|\.\./u.test(name)) {
    throw invalid('Invalid plugin name')
  }
  const metadata = ['version', 'description', 'homepage', 'repository', 'license']
  if (schemaVersion === '1.1.0') metadata.push('displayName', 'privacyPolicyUrl', 'termsOfServiceUrl')
  const validators = new Map(metadata.map(key => [key, string]))
  validators.set('keywords', strings)
  validators.set('author', value => record(value) && fields(value, ['name', 'email', 'url']) && Object.values(value).every(string))
  validators.set('extensions', extensions)
  for (const [key, value] of Object.entries(root)) {
    if (key === '$schema' || key === 'name') continue
    const validate = validators.get(key)
    if (!validate) diagnostics.push('Ignored unknown plugin.json field' + label(key))
    else if (!validate(value)) throw invalid('Invalid plugin.json field ' + key)
  }
  return { name, version, schemaVersion }
}

// Read only top-level skill fields. Indented metadata cannot supply a missing name.
function validSkill(id, bytes) {
  if (id.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)) return false
  const front = decode(bytes).replaceAll('\r\n', '\n').match(/^---\n([\s\S]*?)\n---(?:\n|$)/u)
  if (!front) return false
  const values = new Map()
  let block
  let blockMode
  for (const line of front[1].split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue
    if (line.startsWith(' ')) {
      if (block) {
        const trimmed = line.trim()
        if (blockMode === 'plain') {
          if (trimmed.startsWith('#') || /^-(?:\s|$)/u.test(trimmed) || /^[\w-]+:(?:\s|$)/u.test(trimmed) || /^[\[\]{}]/u.test(trimmed)) return false
          const cleaned = trimmed.replace(/\s+#.*$/u, '').trim()
          if (!cleaned) return false
          values.set(block, (values.get(block) ? values.get(block) + ' ' : '') + cleaned)
        } else {
          values.set(block, (values.get(block) ? values.get(block) + '\n' : '') + trimmed)
        }
      }
      continue
    }
    const match = /^([\w-]+):(?:\s+(.*))?$/u.exec(line)
    if (!match || values.has(match[1])) return false
    const [, key, raw = ''] = match
    block = null
    blockMode = null
    let value = raw.trim()
    if (/^['"]/u.test(value)) {
      const quoted = /^('(?:[^']|'')*'|"(?:[^"\\]|\\.)*")(?:\s+#.*)?$/u.exec(value)
      if (!quoted) return false
      value = quoted[1].slice(1, -1)
    } else {
      value = value.replace(/\s+#.*$/u, '').trim()
      if (!value && (key === 'description' || key === 'compatibility')) {
        block = key
        blockMode = 'plain'
      } else if (/^[|>][-+]?$/u.test(value)) {
        block = key
        blockMode = 'block'
      } else if (/^(?:#|\[|\{|null$|~$|true$|false$)/iu.test(value) && key !== 'metadata') return false
    }
    values.set(key, block ? '' : value)
  }
  const description = values.get('description')?.trim()
  return values.get('name') === id && description && description.length <= 1024 && (values.get('compatibility') ?? '').length <= 500
}

function safePath(path) {
  return path.split('/').every(part => part && !/[. ]$/u.test(part) && !/[\\:*?"<>|\p{Cc}]/u.test(part))
}

function validCwd(cwd, directories) {
  if (!string(cwd)) return false
  const match = /^(?:\.\/|\$\{(PLUGIN_ROOT|PLUGIN_DATA)\}(?:\/|$))(.*)$/u.exec(cwd)
  if (!match) return false
  const path = match[2].replace(/\/$/u, '')
  return !match[2] || (safePath(path) && !/\$\{PLUGIN_(ROOT|DATA)\}/u.test(path) &&
    (match[1] === 'PLUGIN_DATA' || directories.has(path)))
}

function stdio(server, files, directories) {
  const { command, args = [], env = {}, cwd = './' } = server
  if (!string(command) || !strings(args) || !record(env) || !Object.values(env).every(string)) return null
  if (!validCwd(cwd, directories) || args.some(arg => arg.includes('\0'))) return null
  const names = new Set()
  for (const [key, value] of Object.entries(env)) {
    try {
      checkField('stdio', key)
    } catch {
      return null
    }
    if (SENSITIVE_ENV_PATTERN.test(key) || names.has(key.toUpperCase()) || value.includes('\0')) return null
    names.add(key.toUpperCase())
  }
  const bundled = command.startsWith('./')
  const program = bundled ? command.slice(2) : command
  if (!/^[a-zA-Z0-9_+.@/-]+$/u.test(program) || !safePath(program)) return null
  if (bundled ? !files.has(program) : program.includes('/')) return null
  const inputs = [...args, ...Object.values(env), cwd]
  const dependencies = ['PLUGIN_ROOT', 'PLUGIN_DATA'].filter(key => inputs.some(value => value.includes('$' + '{' + key + '}')))
  return { program: command, dependencies }
}

function credentialKey(key) {
  return /(?:auth|authorization|cookie|apikey|token|password|passwd|secret|credential|signature|sessionid|bearer)$|^(?:key|sig|pwd|session)$/u.test(key.toLowerCase().replace(/[^a-z0-9]/gu, ''))
}

function httpTarget({ url, headers = {} }) {
  if (!string(url) || !record(headers) || !/^https?:\/\/[^/?#]+/iu.test(url) || /[#\\\s\p{Cc}]/u.test(url)) return null
  if (url.split(/[/?]/u)[2].includes('@')) return null
  try {
    const { hostname, protocol, searchParams } = new URL(url)
    for (const key of searchParams.keys()) if (credentialKey(key)) return null
    if (protocol === 'http:' && hostname !== 'localhost' && hostname !== '[::1]' && !/^127(?:\.\d+){3}$/u.test(hostname)) return null
    const names = new Set()
    for (const [key, value] of Object.entries(headers)) {
      if (credentialKey(key) || !string(value) || names.has(key.toLowerCase())) return null
      checkField('streamable-http', key)
      validateHeaderValue(key, value)
      names.add(key.toLowerCase())
    }
    return { target: url, dependencies: [] }
  } catch {
    // URL and header errors can quote credentials from the package.
    return null
  }
}

function serverPreview(server, schemaVersion, files, directories) {
  if (!record(server)) return null
  const keys = ['type']
  if (schemaVersion === '1.1.0') {
    keys.push('extensions')
    if ('extensions' in server && !extensions(server.extensions)) return null
  }
  if (server.type === 'stdio' && fields(server, [...keys, 'command', 'cwd', 'args', 'env'])) {
    return stdio(server, files, directories)
  }
  if (server.type === 'streamable-http' && fields(server, [...keys, 'url', 'headers'])) return httpTarget(server)
  return null
}

export function parsePluginPreview(files, directories, onMcp) {
  const diagnostics = []
  const components = []
  const root = manifest(files.get('plugin.json'), diagnostics)
  if (files.has('skills')) diagnostics.push('Invalid skills directory')
  for (const [path, bytes] of files) {
    const id = /^skills\/([^/]+)\/SKILL\.md$/u.exec(path)?.[1]
    if (!id) continue
    if (validSkill(id, bytes)) components.push({ type: 'skill', id, dependencies: [] })
    else diagnostics.push('Skipped invalid skill' + label(id))
  }
  if (files.has('mcp.json') || directories.has('mcp.json')) {
    const config = json(files.get('mcp.json'))
    if (!record(config) || !fields(config, ['$schema', 'mcpServers']) || !record(config.mcpServers)) {
      diagnostics.push('Skipped invalid mcp.json')
    } else if (config.$schema !== schema(root.schemaVersion, 'mcp')) {
      diagnostics.push('Skipped mismatched mcp.json schema')
    } else {
      for (const [id, server] of Object.entries(config.mcpServers)) {
        const summary = serverPreview(server, root.schemaVersion, files, directories)
        if (summary && id.trim() && !/\p{Cc}/u.test(id)) {
          components.push({ type: 'mcp', id, transport: server.type, ...summary })
          onMcp?.(id, server)
        } else diagnostics.push((server?.type === 'sse' ? 'Skipped unsupported SSE server' : 'Skipped invalid MCP server') + label(id))
      }
    }
  }
  if (files.has('hooks.json') || directories.has('hooks.json')) diagnostics.push('Skipped unsupported hooks.json')
  if (!components.length) diagnostics.push('No usable components')
  return { ...root, components, diagnostics }
}
