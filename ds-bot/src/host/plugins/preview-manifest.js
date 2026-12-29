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

const yamlEscapes = new Map(Object.entries({
  '0': '\0', a: '\x07', v: '\v', e: '\x1b', ' ': ' ', N: '\u0085', _: '\u00a0', L: '\u2028', P: '\u2029',
}))

function decodeDoubleQuotedScalar(scalar) {
  const json = scalar.replace(/\\(x[\da-fA-F]{2}|U[\da-fA-F]{8}|.)/gu, (raw, code) => {
    if (code.length > 2) return JSON.stringify(String.fromCodePoint(Number.parseInt(code.slice(1), 16))).slice(1, -1)
    return yamlEscapes.has(code) ? JSON.stringify(yamlEscapes.get(code)).slice(1, -1) : raw
  })
  return JSON.parse(json)
}

function parseQuotedScalar(raw) {
  const quoted = /^('(?:[^']|'')*'|"(?:[^"\\]|\\.)*")(?:\s+#.*)?$/u.exec(raw)
  if (!quoted) return null
  const scalar = quoted[1]
  if (scalar.startsWith("'")) return scalar.slice(1, -1).replaceAll("''", "'")
  try {
    return decodeDoubleQuotedScalar(scalar)
  } catch {
    return null
  }
}

const MAX_FLOW_DEPTH = 32

// Validate a single- or multi-line YAML flow mapping for `metadata:` frontmatter.
// Scans raw text directly so `#` inside quoted values is not stripped as a comment.
function validFlowMapping(src) {
  let i = 0
  const skipInlineWs = () => {
    while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i++
  }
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
  const readQuoted = (quote, multiline = true) => {
    i++
    while (i < src.length) {
      if (!multiline && src[i] === '\n') return false
      if (quote === '"' && src[i] === '\\') {
        if (i + 1 >= src.length) return false
        if (!multiline && src[i + 1] === '\n') return false
        i += 2
        continue
      }
      if (quote === "'" && src[i] === "'" && src[i + 1] === "'") { i += 2; continue }
      if (src[i] === quote) { i++; return true }
      i++
    }
    return false
  }
  const readPlain = (multiline = false) => {
    const start = i
    while (i < src.length && !',{}[]'.includes(src[i])) {
      if (src[i] === '\n') {
        if (!multiline) break
        // YAML flow plain values may fold across blank lines onto indented continuation
        // lines, but comments or closing/flow indicators terminate the scalar.
        let j = i
        let indent = 0
        while (j < src.length && src[j] === '\n') {
          j++
          const lineStart = j
          while (j < src.length && (src[j] === ' ' || src[j] === '\t')) j++
          indent = j - lineStart
          if (j < src.length && src[j] === '\n') continue
          break
        }
        if (j < src.length && indent > 0 && src[j] !== '#' && !',{}[]'.includes(src[j])) {
          i = j
          continue
        }
        break
      }
      if (src[i] === '#' && i > start && (src[i - 1] === ' ' || src[i - 1] === '\t')) break
      if (src[i] === ':' && (i + 1 === src.length || ' \t\n,{}[]'.includes(src[i + 1]))) break
      i++
    }
    return src.slice(start, i).trim().length > 0
  }
  const readValue = depth => {
    skipWs()
    if (i >= src.length) return false
    if (src[i] === '{') return readMapping(depth)
    if (src[i] === '[') return readSequence(depth)
    if (src[i] === '"' || src[i] === "'") return readQuoted(src[i], true)
    return readPlain(true)
  }
  const readSequence = depth => {
    if (depth >= MAX_FLOW_DEPTH || src[i++] !== '[') return false
    skipWs()
    if (src[i] === ']') { i++; return true }
    while (true) {
      if (!readValue(depth + 1)) return false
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
  const readMapping = depth => {
    if (depth >= MAX_FLOW_DEPTH || src[i++] !== '{') return false
    skipWs()
    if (src[i] === '}') { i++; return true }
    while (true) {
      skipWs()
      // YAML 1.2 implicit keys in flow mappings must stay on the same line as `:`.
      if (src[i] === '"' || src[i] === "'") {
        if (!readQuoted(src[i], false)) return false
      } else if (!readPlain(false)) {
        return false
      }
      skipInlineWs()
      if (src[i++] !== ':') return false
      if (!readValue(depth + 1)) return false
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
  if (!readMapping(0)) return false
  skipWs()
  return i === src.length
}

// Read only top-level skill fields. Indented metadata cannot supply a missing name.
function validSkill(id, bytes) {
  if (id.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)) return false
  const front = decode(bytes).replaceAll('\r\n', '\n').match(/^---\n([\s\S]*?)\n---(?:\n|$)/u)
  if (!front || front[1].length > 65536) return false
  const values = new Map()
  let block = null
  let blockMode = null
  let blockLines = []
  let blockQuoted = false
  function flushBlock() {
    if (!block) return true
    const joined = blockMode === 'plain' ? blockLines.join(' ') : blockLines.join('\n')
    if (blockMode === 'plain' && !blockQuoted && /^(?:null|~|true|false)$/iu.test(joined)) return false
    values.set(block, joined)
    block = null
    blockMode = null
    blockLines = []
    blockQuoted = false
    return true
  }
  const lines = front[1].split('\n')
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]
    if (!line.trim() || line.startsWith('#')) continue
    if (line.startsWith(' ')) {
      if (block) {
        const trimmed = line.trim()
        if (blockMode === 'plain') {
          if (trimmed.startsWith('#')) continue
          if (blockQuoted) return false
          if (blockLines.length === 0) {
            if (/^['"]/u.test(trimmed)) {
              const decoded = parseQuotedScalar(trimmed)
              if (decoded === null) return false
              blockQuoted = true
              blockLines.push(decoded)
              continue
            }
            if (/^(?:-|\?)(?:\s|$)/u.test(trimmed) || /^[\[\]{}&*!%]/u.test(trimmed)) return false
          }
          const cleaned = trimmed.replace(/\s+#.*$/u, '').trim()
          if (!cleaned || /:(?:\s|$)/u.test(cleaned)) return false
          blockLines.push(cleaned)
        } else {
          blockLines.push(trimmed)
        }
      }
      continue
    }
    if (!flushBlock()) return false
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
        if (!next.trim() || next.startsWith('#') || next.startsWith(' ') || next.startsWith('\t') || /^\}(?:[ \t]+(?:#.*)?)?$/u.test(next)) {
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
      const decoded = parseQuotedScalar(value)
      if (decoded === null) return false
      value = decoded
    } else {
      value = value.replace(/\s+#.*$/u, '').trim()
      if (!value && (key === 'description' || key === 'compatibility')) {
        block = key
        blockMode = 'plain'
        blockLines = []
        blockQuoted = false
      } else if (/^[|>][-+]?$/u.test(value)) {
        block = key
        blockMode = 'block'
        blockLines = []
        blockQuoted = false
      } else if (/:(?:\s|$)/u.test(value)) return false
      else if (/^(?:#|\[|\{|null$|~$|true$|false$)/iu.test(value)) return false
    }
    values.set(key, block ? '' : value)
  }
  if (!flushBlock()) return false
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
  return /(?:auth|authorization|cookie|(?:api|access|secret|private|auth)key|token|password|passwd|secret|credential|signature|sessionid|bearer)$|^(?:key|sig|pwd|session)$/u.test(key.toLowerCase().replace(/[^a-z0-9]/gu, ''))
}

function httpTarget({ url, headers = {} }) {
  if (!string(url) || !record(headers) || !/^https?:\/\/[^/?#]+/iu.test(url) || /[#\\\s\p{Cc}]/u.test(url)) return null
  if (url.split(/[/?]/u)[2].includes('@')) return null
  try {
    const { hostname, protocol, searchParams } = new URL(url)
    for (const key of searchParams.keys()) if (credentialKey(key)) return null
    if (protocol === 'http:' && hostname !== 'localhost' && hostname !== '[::1]' && !(isIP(hostname) === 4 && hostname.startsWith('127.'))) return null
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
        const trimmedId = id.trim()
        if (summary && id && id === trimmedId && !/\p{Cc}/u.test(id)) {
          components.push({ type: 'mcp', id, transport: server.type, ...summary })
          onMcp?.(id, server)
        } else if (summary && trimmedId && id !== trimmedId && !/\p{Cc}/u.test(trimmedId)) {
          diagnostics.push('Skipped MCP server with surrounding whitespace' + label(trimmedId))
        } else {
          diagnostics.push((server?.type === 'sse' ? 'Skipped unsupported SSE server' : 'Skipped invalid MCP server') + label(trimmedId || id))
        }
      }
    }
  }
  if (files.has('hooks.json') || directories.has('hooks.json')) diagnostics.push('Skipped unsupported hooks.json')
  if (!components.length) diagnostics.push('No usable components')
  return { ...root, components, diagnostics }
}
