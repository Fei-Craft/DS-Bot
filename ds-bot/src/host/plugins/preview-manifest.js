import { validateHeaderValue } from 'node:http'
import { isIP } from 'node:net'
import { SENSITIVE_ENV_PATTERN } from './env.js'
import { checkField } from './managed-mcp-fields.js'

const schema = (version, kind) => 'https://agent-plugins.org/schemas/' + version + '/' + kind + '.schema.json'
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const string = value => typeof value === 'string'
const strings = value => Array.isArray(value) && value.every(string)
const fields = (value, allowed) => Object.keys(value).every(key => allowed.includes(key))
const extensions = value => record(value) && Object.values(value).every(record)
const presetExtension = 'com.github.fei-craft.ds-bot'
export const presetPath = /^com\.github\.fei-craft\.ds-bot\/presets\/([a-z0-9][a-z0-9_-]{0,63})\.json$/u
const templateRef = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim()
const templateId = value => templateRef(value, 64) && /^[a-z0-9][a-z0-9_-]*$/u.test(value)
const refusedTemplate = message => Object.assign(new Error(message), { code: 'bot/refused' })

function validateBotTemplate(definition) {
  if (!record(definition) ||
    !fields(definition, ['title', 'extends', 'role', 'instructions', 'model', 'agentPreset', 'capabilities']) ||
    (definition.title !== undefined && !templateRef(definition.title, 80)) ||
    (definition.extends !== undefined && !templateId(definition.extends)) ||
    (definition.role !== undefined && (typeof definition.role !== 'string' || definition.role.length > 24)) ||
    (definition.instructions !== undefined && (typeof definition.instructions !== 'string' || definition.instructions.length > 16000)) ||
    (definition.model !== undefined && (!templateRef(definition.model) || !/^[^/\s]+\/[^\s]+$/u.test(definition.model))) ||
    (definition.agentPreset !== undefined && !templateRef(definition.agentPreset)) ||
    (definition.capabilities !== undefined && (!Array.isArray(definition.capabilities) || definition.capabilities.length > 32 ||
      definition.capabilities.some(item => !record(item) || !fields(item, ['id', 'type', 'required']) || !templateRef(item.id, 64) ||
        (item.type !== undefined && !['skill', 'mcp'].includes(item.type)) ||
        (item.required !== undefined && typeof item.required !== 'boolean'))))) {
    throw refusedTemplate('Invalid Bot template fields')
  }
  return definition
}

export function resolveBotTemplate(definitions, start) {
  const seen = new Set()
  function visit(key) {
    if (seen.has(key)) throw refusedTemplate('Bot template inheritance contains a cycle')
    if (seen.size >= 32) throw refusedTemplate('Bot template inheritance is too deep')
    seen.add(key)
    const raw = definitions.get(key)
    if (!raw) throw refusedTemplate('Missing Bot template base: ' + key)
    const { extends: parent, title, ...values } = validateBotTemplate(raw)
    const inherited = parent === undefined ? {} : visit(parent)
    return { ...inherited, ...values, title: title ?? key }
  }
  return visit(start)
}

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
  if (!record(root)) throw new Error('Missing or invalid plugin.json')
  const schemaVersion = ['1.0.0', '1.1.0'].find(v => root.$schema === schema(v, 'plugin'))
  if (!schemaVersion) throw new Error('Unsupported plugin.json schema')
  const { name, version = '' } = root
  if (!string(name) || name.length > 64 || !/^[a-z0-9]/u.test(name) || /[^a-z0-9.-]|[.-]$|--|\.\./u.test(name)) {
    throw new Error('Invalid plugin name')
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
    else if (!validate(value)) throw new Error('Invalid plugin.json field ' + key)
  }
  return { name, version, schemaVersion, presets: root.extensions?.[presetExtension]?.presets }
}

// Validate a single- or multi-line YAML flow mapping for `metadata:` frontmatter.
// Scans raw text directly so `#` inside quoted values is not stripped as a comment.
function validFlowMapping(src) {
  let i = 0
  const skipWs = () => {
    while (i < src.length) {
      if (src[i] === ' ' || src[i] === '\t' || src[i] === '\n') { i++; continue }
      if (src[i] === '#' && (i === 0 || src[i - 1] === ' ' || src[i - 1] === '\t' || src[i - 1] === '\n')) {
        while (i < src.length && src[i] !== '\n') i++
        continue
      }
      break
    }
  }
  const readQuoted = quote => {
    i++
    while (i < src.length) {
      if (quote === '"' && src[i] === '\\') {
        if (i + 1 >= src.length) return false
        i += 2
        continue
      }
      if (quote === "'" && src[i] === "'" && src[i + 1] === "'") { i += 2; continue }
      if (src[i] === quote) { i++; return true }
      i++
    }
    return false
  }
  const readPlain = () => {
    const start = i
    while (i < src.length && !',{}[]'.includes(src[i])) {
      if (src[i] === '#' && i > start && (src[i - 1] === ' ' || src[i - 1] === '\t' || src[i - 1] === '\n')) break
      if (src[i] === ':' && (i + 1 === src.length || ' \t\n,{}[]'.includes(src[i + 1]))) break
      i++
    }
    return src.slice(start, i).trim().length > 0
  }
  const readValue = () => {
    skipWs()
    if (i >= src.length) return false
    if (src[i] === '{') return readMapping()
    if (src[i] === '[') return readSequence()
    if (src[i] === '"' || src[i] === "'") return readQuoted(src[i])
    return readPlain()
  }
  const readSequence = () => {
    if (src[i++] !== '[') return false
    skipWs()
    if (src[i] === ']') { i++; return true }
    while (true) {
      if (!readValue()) return false
      skipWs()
      if (src[i] === ',') {
        i++
        skipWs()
        if (src[i] === ']') { i++; return true }
        continue
      }
      if (src[i] === ']') { i++; return true }
      return false
    }
  }
  const readMapping = () => {
    if (src[i++] !== '{') return false
    skipWs()
    if (src[i] === '}') { i++; return true }
    while (true) {
      skipWs()
      if (src[i] === '"' || src[i] === "'") {
        if (!readQuoted(src[i])) return false
      } else if (!readPlain()) {
        return false
      }
      skipWs()
      if (src[i++] !== ':') return false
      if (!readValue()) return false
      skipWs()
      if (src[i] === ',') {
        i++
        skipWs()
        if (src[i] === '}') { i++; return true }
        continue
      }
      if (src[i] === '}') { i++; return true }
      return false
    }
  }
  skipWs()
  if (!readMapping()) return false
  skipWs()
  return i === src.length
}

// Read only top-level skill fields. Indented metadata cannot supply a missing name.
export function parsePluginSkill(id, bytes) {
  if (id.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)) return false
  const front = decode(bytes).replaceAll('\r\n', '\n').match(/^---\n([\s\S]*?)\n---(?:\n|$)/u)
  if (!front || front[1].length > 65536) return false
  const values = new Map()
  let block = null
  let blockLines = []
  const flushBlock = () => {
    if (!block) return
    values.set(block, blockLines.join('\n'))
    block = null
    blockLines = []
  }
  const lines = front[1].split('\n')
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]
    if (!line.trim() || line.startsWith('#')) continue
    if (line.startsWith(' ')) {
      if (block) blockLines.push(line.trim())
      continue
    }
    flushBlock()
    const match = /^([\w-]+):(?:\s+(.*))?$/u.exec(line)
    if (!match || values.has(match[1])) return false
    const [, key, raw = ''] = match
    let value = raw.trim()
    if (key === 'metadata') {
      if (!value || value.startsWith('#')) {
        values.set(key, '')
        continue
      }
      if (!value.startsWith('{')) return false
      const parts = [value]
      while (idx + 1 < lines.length) {
        const next = lines[idx + 1]
        if (!next.trim() || next.startsWith('#') || next.startsWith(' ') || next.startsWith('\t') || /^\}(?:\s+#.*)?$/u.test(next)) {
          parts.push(next)
          idx++
          continue
        }
        break
      }
      const flow = parts.join('\n')
      if (!validFlowMapping(flow)) return false
      values.set(key, flow)
      continue
    }
    if (/^['"]/u.test(value)) {
      const quoted = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')(?:\s+#.*)?\s*$/u.exec(value)
      if (!quoted) return false
      value = quoted[1] ?? quoted[2].replaceAll("''", "'")
    } else {
      value = value.replace(/\s+#.*$/u, '').trim()
      if (!['user-invocable', 'disable-model-invocation'].includes(key)) {
        if (/^[|>][-+]?$/u.test(value)) {
          block = key
          blockLines = []
        } else if (/^(?:#|\[|\{|null$|~$|true$|false$)/iu.test(value)) return false
      }
    }
    if (['user-invocable', 'disable-model-invocation'].includes(key) && !['true', 'false'].includes(value)) {
      return false
    }
    values.set(key, block ? '' : value)
  }
  flushBlock()
  const description = values.get('description')?.trim()
  if (values.get('name') !== id || !description || description.length > 1024 || (values.get('compatibility') ?? '').length > 500) return false
  return { description, values, content: front.input.slice(front[0].length).trim() }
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
    const { hostname, protocol, origin, searchParams } = new URL(url)
    for (const key of searchParams.keys()) if (credentialKey(key)) return null
    if (protocol === 'http:' && hostname !== 'localhost' && hostname !== '[::1]' && hostname !== '::1' &&
      !(isIP(hostname) === 4 && hostname.startsWith('127.'))) return null
    const names = new Set()
    for (const [key, value] of Object.entries(headers)) {
      if (credentialKey(key) || !string(value) || names.has(key.toLowerCase())) return null
      checkField('streamable-http', key)
      validateHeaderValue(key, value)
      names.add(key.toLowerCase())
    }
    return { target: origin, dependencies: [] }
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

export function parsePluginPreview(files, directories, onMcp, onPreset) {
  const diagnostics = []
  const components = []
  const { presets, ...root } = manifest(files.get('plugin.json'), diagnostics)
  if (presets !== undefined) {
    if (!strings(presets)) diagnostics.push('Invalid plugin presets declaration')
    else {
      const parsedPresets = new Map()
      for (const path of [...new Set(presets)].sort()) {
        const id = presetPath.exec(path)?.[1]
        const definition = id && json(files.get(path))
        if (!id || !record(definition)) diagnostics.push('Skipped invalid plugin preset' + label(id ?? ''))
        else parsedPresets.set(id, definition)
      }
      for (const [id, definition] of parsedPresets) {
        try {
          resolveBotTemplate(parsedPresets, id)
          components.push({ type: 'preset', id, dependencies: [] })
          onPreset?.(id, definition)
        } catch {
          diagnostics.push('Skipped invalid plugin preset' + label(id))
        }
      }
    }
  }
  if (files.has('skills')) diagnostics.push('Invalid skills directory')
  for (const [path, bytes] of files) {
    const id = /^skills\/([^/]+)\/SKILL\.md$/u.exec(path)?.[1]
    if (!id) continue
    if (parsePluginSkill(id, bytes)) components.push({ type: 'skill', id, dependencies: [] })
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
