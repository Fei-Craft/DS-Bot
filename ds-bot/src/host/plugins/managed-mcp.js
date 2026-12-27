import { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { validateHeaderValue } from 'node:http'
import { createGateway } from '../connectors/gateway.js'
import { decidePluginAuthorization } from '../feature-plugin-authorization.js'
import { createMcpClientLoader } from '../mcp-client-loader.js'
import { officeNode } from '../office-skills.js'
import { assertBindingField, resolveManagedMcp } from './managed-mcp-config.js'

const denied = () => new Error('Managed MCP unavailable or authorization expired')
const text = value => typeof value === 'string' && value.trim() !== ''
const WHOLE_SECRET_LENGTH = 8
const WORD_CHAR = /^[\p{L}\p{N}]$/u
const isWordChar = char => char !== '' && WORD_CHAR.test(char)

function prevCodePoint(str, index) {
  if (index <= 0) return ''
  const code = str.codePointAt(index - 1)
  if (code >= 0xDC00 && code <= 0xDFFF && index >= 2) {
    const pair = str.codePointAt(index - 2)
    if (pair >= 0x10000) return String.fromCodePoint(pair)
  }
  return String.fromCodePoint(code)
}

const nextCodePoint = (str, index) => (index >= str.length ? '' : String.fromCodePoint(str.codePointAt(index)))

function containsWholeToken(haystack, needle) {
  let at = 0
  while (at <= haystack.length - needle.length) {
    const pos = haystack.indexOf(needle, at)
    if (pos === -1) return false
    if (!isWordChar(prevCodePoint(haystack, pos)) && !isWordChar(nextCodePoint(haystack, pos + needle.length))) return true
    at = pos + 1
  }
  return false
}

// Match short credentials (< 8 chars, aligned with secrets.js WHOLE_VALUE) only on
// token boundaries so ordinary prose like "device" does not false-positive on "dev".
function reflectsCredential(result, secret) {
  if (!secret) return null
  const short = secret.length < WHOLE_SECRET_LENGTH
  const needles = [secret]
  if (!short) {
    const encoded = encodeURIComponent(secret)
    if (encoded !== secret) needles.push(encoded)
    needles.push(Buffer.from(secret, 'utf8').toString('base64'))
  }
  const matches = candidate => typeof candidate === 'string' && candidate.length >= secret.length && (
    short
      ? containsWholeToken(candidate, secret)
      : needles.some(needle => candidate.includes(needle))
  )
  let matched = false
  JSON.stringify(result, (key, part) => {
    if (!matched && (matches(key) || matches(part))) matched = true
    return part
  })
  return matched ? (short ? 'short' : 'full') : null
}

// The SDK inherits stderr. Keep server diagnostics out of host logs and forward EOF on disposal.
const launch = `
  const names = JSON.parse(process.argv[1])
  const env = Object.fromEntries(names.map(key => [key, process.env[key]]))
  const child = require('node:child_process').spawn(process.argv[2], process.argv.slice(3), {
    env,
    stdio: ['pipe', 'inherit', 'ignore'], shell: false,
  })
  child.on('error', () => process.exit(1))
  child.on('exit', () => process.exit())
  child.stdin.on('error', () => {})
  process.on('SIGTERM', () => child.kill('SIGKILL'))
  process.stdin.pipe(child.stdin)
  process.stdin.on('end', () => child.kill('SIGKILL'))
`

async function targetOf(config) {
  if (config.transport === 'streamable-http') return config.url
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(config.command)) hash.update(chunk)
  return JSON.stringify([config.command, hash.digest('hex'), config.cwd, config.env.PLUGIN_DATA])
}

// Only host-selected references cross this boundary. Neither preview nor grants contain values.
export async function describeManagedMcp(store, component, dataDirectory, binding) {
  const resolved = await store.resolveComponent(component)
  if (!resolved) throw denied()
  const config = await resolveManagedMcp(resolved, dataDirectory)
  if (binding) {
    if (Object.keys(binding).some(key => !['kind', 'id', 'field', 'purpose'].includes(key))) throw denied()
    if (binding.kind !== 'secret' || !text(binding.id) || !text(binding.purpose)) throw denied()
    assertBindingField(config, binding.field)
  }
  const purpose = binding ? JSON.stringify([binding.kind, binding.id, binding.field, binding.purpose]) : 'anonymous'
  return { component, revision: resolved.revision, generation: resolved.generation, target: await targetOf(config), purpose }
}

function privateRegistry() {
  const context = new Context()
  const tools = new Map()
  let resources
  context.provide('tools')
  context.set('tools', { register(tool) {
    tools.set(tool.name, tool)
    return () => tools.delete(tool.name)
  } })
  context.provide('mcpResources')
  context.set('mcpResources', { register(_, service) { resources = service } })
  return { context, tools, resource: (query, exec) => resources.request(query, exec) }
}

// F owns the revocation signal, subject isolation and the existing action approval guard.
// facts() must synchronously resolve live session policy, including the actual recipient.
export function createManagedMcpAdapter({ ctx, store, facts, approve, credential, onFatal, load = createMcpClientLoader(ctx) }) {
  return async function connect(input, signal) {
    const { request, binding, dataDirectory } = structuredClone(input)
    const controller = new AbortController()
    const registry = privateRegistry()
    signal.throwIfAborted()
    let gateway, fiber, closing, value, boundFields
    let boundKeys = []
    const invalidated = denied()
    function release() {
      if (!closing) {
        signal.removeEventListener('abort', release)
        controller.abort()
        if (boundFields) for (const key of boundKeys) delete boundFields[key]
        boundKeys = []
        value = undefined
        closing = Promise.allSettled([
          Promise.resolve().then(() => gateway?.close()),
          Promise.resolve().then(() => fiber?.dispose()),
        ]).then(([http, client]) => {
          if (client.status === 'fulfilled') fiber = undefined
          if (http.status === 'rejected' || client.status === 'rejected') {
            closing = undefined
            throw denied()
          }
        })
        closing.catch(() => {})
      }
      return closing
    }
    signal.addEventListener('abort', release, { once: true })
    async function check(operation, active = controller.signal, options) {
      active.throwIfAborted()
      let resolved, config, target, record
      try {
        resolved = await store.resolveComponent(request.component, active)
        if (!resolved) throw invalidated
        config = await resolveManagedMcp(resolved, dataDirectory)
        target = await targetOf(config)
        record = (await store.list()).find(item => item.sourceId === resolved.component.owner)
      } catch {
        active.throwIfAborted()
        throw invalidated
      }
      if (!record || record.generation !== resolved.generation || record.fingerprint !== resolved.revision) throw invalidated
      const { session, enabled, terminated, subject, isolated } = facts()
      if (isolated !== true || session.intent !== 'execute') throw invalidated
      // DSH synchronizes tools during startup and can refresh them on list changes.
      // Both grants must remain live for the lifetime of either transport.
      for (const required of new Set(['connect', 'tools/list', operation])) {
        const original = { ...request, operation: required }
        const current = { component: resolved.component.key, revision: resolved.revision, generation: resolved.generation,
          operation: required, target, purpose: request.purpose, subject, enabled, terminated }
        if (!record.grants.some(grant =>
          decidePluginAuthorization({ request: original, current, grant, session }).decision === 'continue')) {
          throw required === 'connect' || required === 'tools/list' ? invalidated : denied()
        }
      }
      active.throwIfAborted()
      if (options) config = await resolveManagedMcp(resolved, dataDirectory, options)
      active.throwIfAborted()
      return config
    }
    async function authorize(operation, payload, active = controller.signal, callId) {
      await check(operation, active)
      if (await approve(structuredClone({ ...request, operation }), structuredClone(payload), active, callId) !== true) throw denied()
      return check(operation, active)
    }
    async function run(operation, payload, execute, callSignal, callId) {
      const active = callSignal ? AbortSignal.any([controller.signal, callSignal]) : controller.signal
      try {
        const snapshot = structuredClone(payload)
        if (operation === 'tools/list') await check(operation, active)
        else await authorize(operation, snapshot, active, callId)
        const result = await execute(snapshot, { signal: active })
        await check(operation, active)
        const leak = reflectsCredential(result, value)
        // Full-length credential reflection tears down the shared mount; short
        // token-boundary hits reject the call without aborting sibling calls.
        if (leak === 'full') throw invalidated
        if (leak === 'short') throw denied()
        return result
      } catch (error) {
        if (error === invalidated && !closing) {
          const closed = release()
          if (operation !== 'tools/list') await onFatal?.()
          await closed
        }
        throw denied()
      }
    }
    try {
      if (request.operation !== 'connect') throw denied()
      const summary = await describeManagedMcp(store, request.component, dataDirectory, binding)
      if (summary.purpose !== request.purpose) throw denied()
      await authorize('connect')
      const initial = await authorize('tools/list', {})
      const client = await load()
      controller.signal.throwIfAborted()
      const serverName = 'managed'
      if (initial.transport === 'streamable-http') {
        gateway = createGateway({ credential: id => id === serverName && !controller.signal.aborted ? initial : undefined,
          readOnly: () => facts().session.readOnly,
          // Managed MCP has no `managed` connector entry or OAuth sign-in flow.
          rewriteUnauthorized: false,
          beforeForward: async (url, path) => {
            if (path !== '/' || url !== initial.url) throw denied()
            await check('connect')
          } })
        await gateway.listen()
        if (controller.signal.aborted) {
          await gateway.close()
          throw denied()
        }
      }
      await check('connect')
      if (binding) {
        value = await credential(structuredClone(binding), structuredClone(request), controller.signal)
        if (!text(value) || value.includes('\0')) throw denied()
      }
      const config = await check('connect', controller.signal, { createDataCwd: true })
      if (binding) assertBindingField(config, binding.field)
      if (gateway) {
        if (binding) {
          validateHeaderValue(binding.field, value)
          boundFields = initial.headers
          boundKeys = [binding.field]
          boundFields[binding.field] = value
        }
        config.url = gateway.urlFor(serverName)
        config.headers = gateway.headers()
      } else {
        if (binding) {
          boundFields = config.env
          // Windows spawn keeps the first spelling when the SDK merges the parent environment.
          // Populate every case-insensitive alias present in config.env so no scrubbed sibling wins,
          // and keep the canonical binding.field spelling for the grandchild allowlist.
          const aliases = process.platform === 'win32'
            ? Object.keys(boundFields).filter(key => key.toUpperCase() === binding.field.toUpperCase())
            : []
          boundKeys = [...new Set([...aliases, binding.field])]
          for (const key of boundKeys) boundFields[key] = value
        }
        const bindingUpper = binding?.field.toUpperCase()
        const names = Object.keys(config.env).filter(key => {
          const upper = key.toUpperCase()
          if (upper === 'ELECTRON_RUN_AS_NODE') return false
          if (process.platform === 'win32' && bindingUpper && upper === bindingUpper && key !== binding.field) return false
          return config.env[key] !== '' || config.declared.includes(key)
        })
        delete config.declared
        config.args = ['-e', launch, '--', JSON.stringify(names), config.command, ...config.args]
        const { node } = officeNode()
        if (node) config.command = node
        else if (process.versions.electron !== undefined && process.env.ELECTRON_RUN_AS_NODE === '1') {
          config.env.ELECTRON_RUN_AS_NODE = '1'
          config.command = process.execPath
        } else throw denied()
      }
      const options = client.Config({ ...config, serverName, expandTemplates: false, reconnect: { enabled: false },
        failOnStartupError: true, startupTimeoutMs: 15000 })
      controller.signal.throwIfAborted()
      fiber = registry.context.plugin(client, options)
      await fiber.await()
      await check('connect')
      return {
        release,
        listTools: () => run('tools/list', {}, () => Array.from(registry.tools.values(), tool => ({
          name: tool.name.slice('mcp__managed__'.length), description: tool.description, inputSchema: structuredClone(tool.parameters),
        }))),
        listResources: (cursor, active, callId) => run('resources/list', { method: 'resources/list', cursor }, registry.resource, active, callId),
        call: (name, args, active, callId) => text(name) ? run('tools/call:' + name, args, (body, exec) =>
          registry.tools.get('mcp__managed__' + name).execute(body, exec), active, callId) : Promise.reject(denied()),
        read: (uri, active, callId) => text(uri) ? run('resources/read:' + uri, { method: 'resources/read', uri }, registry.resource, active, callId) : Promise.reject(denied()),
      }
    } catch {
      await release()
      throw denied()
    }
  }
}
