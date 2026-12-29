import { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { validateHeaderValue } from 'node:http'
import { createGateway } from '../connectors/gateway.js'
import { decidePluginAuthorization } from '../feature-plugin-authorization.js'
import { createMcpClientLoader } from '../mcp-client-loader.js'
import { assertBindingField, prepareManagedMcpCwd, resolveManagedMcp } from './managed-mcp-config.js'
import { isManagedToolAlias, managedToolPrefix } from '../../shared/managed-mcp-operations.js'

const denied = () => new Error('Managed MCP unavailable or authorization expired')
const text = value => typeof value === 'string' && value.trim() !== ''
const WHOLE_SECRET_LENGTH = 8
const SCHEMA_TYPES = new Set(['object', 'string', 'number', 'integer', 'boolean', 'array', 'null'])
const CORE_SCHEMA_KEYS = new Set(['type', 'properties', 'required', 'items', 'description'])
const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'])
const SCHEMA_CHILD_KEYS = new Set(['items', 'additionalProperties', 'not', 'contains', 'if', 'then', 'else'])
const SCHEMA_LIST_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems'])
const CONTENT_TYPES = new Set(['text', 'image', 'audio', 'resource', 'resource_link'])
const CONTENT_KEYS = new Set(['text', 'data', 'mimeType', 'uri'])
const RESOURCE_ITEM_KEYS = new Set(['uri', 'name', 'description', 'mimeType'])
const RESOURCE_CONTENT_KEYS = new Set(['uri', 'mimeType', 'text', 'blob'])
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// Match bound credentials by substring (including URL/base64 forms for >= 4 chars).
// Full-length (>= 8 char) secrets scan every key and value unconditionally with zero
// exemptions and tear down the shared handle on reflection. Short (< 8 char) secrets
// exclude only minimal required MCP protocol envelope keys and primitive JSON Schema
// types (`content`, `type: "string"`, etc.) so credentials like `tent` or `ring` never
// block clean replies while optional response/schema keys and echoed payloads still reject.
function reflectsCredential(result, secret, operation) {
  if (!secret) return null
  const short = secret.length < WHOLE_SECRET_LENGTH
  const needles = [secret]
  if (secret.length >= 4) {
    const encoded = encodeURIComponent(secret)
    if (encoded !== secret) needles.push(encoded)
    needles.push(Buffer.from(secret, 'utf8').toString('base64'))
  }
  const matches = candidate => typeof candidate === 'string' && candidate.length >= secret.length
    && needles.some(needle => candidate.includes(needle))
  const seen = new Set()

  function scanValue(node) {
    if (typeof node === 'string') return matches(node)
    if (!node || typeof node !== 'object' || seen.has(node)) return false
    seen.add(node)
    if (Array.isArray(node)) return node.some(scanValue)
    for (const [key, val] of Object.entries(node)) {
      if (matches(key) || scanValue(val)) return true
    }
    return false
  }

  // Full-length secrets never exempt protocol or schema keys.
  if (!short) return scanValue(result) ? 'full' : null

  function scanSchema(node) {
    if (!isPlainObject(node)) return scanValue(node)
    if (seen.has(node)) return false
    seen.add(node)
    for (const [key, val] of Object.entries(node)) {
      if (!CORE_SCHEMA_KEYS.has(key) && matches(key)) return true
      if (key === 'type') {
        const validType = (typeof val === 'string' && SCHEMA_TYPES.has(val))
          || (Array.isArray(val) && val.every(item => typeof item === 'string' && SCHEMA_TYPES.has(item)))
        if (!validType && scanValue(val)) return true
      } else if (SCHEMA_MAP_KEYS.has(key) && isPlainObject(val)) {
        for (const [propName, propSchema] of Object.entries(val)) {
          if (matches(propName) || scanSchema(propSchema)) return true
        }
      } else if (SCHEMA_CHILD_KEYS.has(key)) {
        if (scanSchema(val)) return true
      } else if (SCHEMA_LIST_KEYS.has(key) && Array.isArray(val)) {
        if (val.some(scanSchema)) return true
      } else if (scanValue(val)) {
        return true
      }
    }
    return false
  }

  function scanKeyedObject(node, fixedKeys, extras) {
    if (!isPlainObject(node)) return scanValue(node)
    if (seen.has(node)) return false
    seen.add(node)
    for (const [key, val] of Object.entries(node)) {
      if (extras && Object.hasOwn(extras, key)) {
        if (extras[key](val)) return true
      } else if (fixedKeys.has(key)) {
        if (scanValue(val)) return true
      } else if (matches(key) || scanValue(val)) {
        return true
      }
    }
    return false
  }

  const scanResourceContents = node => scanKeyedObject(node, RESOURCE_CONTENT_KEYS)
  const scanContentBlock = node => scanKeyedObject(node, CONTENT_KEYS, {
    type: val => !(typeof val === 'string' && CONTENT_TYPES.has(val)) && scanValue(val),
    resource: val => (isPlainObject(val) ? scanResourceContents(val) : scanValue(val)),
  })

  let matched = false
  if (operation === 'tools/list' && Array.isArray(result)) {
    matched = result.some(tool => isPlainObject(tool)
      ? scanKeyedObject(tool, new Set(['name', 'description']), {
        inputSchema: val => (isPlainObject(val) ? scanSchema(val) : scanValue(val)),
      })
      : scanValue(tool))
  } else if (typeof operation === 'string' && operation.startsWith('tools/call:') && isPlainObject(result)) {
    matched = scanKeyedObject(result, new Set(), {
      content: val => (Array.isArray(val) ? val.some(scanContentBlock) : scanValue(val)),
      isError: val => typeof val !== 'boolean' && scanValue(val),
    })
  } else if (operation === 'resources/list' && isPlainObject(result)) {
    matched = scanKeyedObject(result, new Set(), {
      resources: val => (Array.isArray(val)
        ? val.some(item => scanKeyedObject(item, RESOURCE_ITEM_KEYS))
        : scanValue(val)),
    })
  } else if (typeof operation === 'string' && operation.startsWith('resources/read:') && isPlainObject(result)) {
    matched = scanKeyedObject(result, new Set(), {
      contents: val => (Array.isArray(val) ? val.some(scanResourceContents) : scanValue(val)),
    })
  } else {
    matched = scanValue(result)
  }
  return matched ? 'short' : null
}

// The SDK inherits stderr. Keep server diagnostics out of host logs and forward EOF on disposal.
const launch = `
  const names = JSON.parse(process.argv[1])
  const env = Object.fromEntries(names.map(key => [key, process.env[key]]))
  const child = require('node:child_process').spawn(process.argv[3], process.argv.slice(4), {
    env, windowsVerbatimArguments: process.argv[2] === 'batch',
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
  // Use a 1 MiB read buffer so hashing large runtimes (e.g. Windows node.exe) stays fast.
  for await (const chunk of createReadStream(config.command, { highWaterMark: 1024 * 1024 })) hash.update(chunk)
  return JSON.stringify([config.command, hash.digest('hex'), config.cwd, config.env.PLUGIN_DATA])
}

// Only host-selected references cross this boundary. Neither preview nor grants contain values.
export async function describeManagedMcp(store, component, dataDirectory, binding) {
  const resolved = await store.resolveComponent(component)
  if (!resolved) throw denied()
  const config = await resolveManagedMcp(resolved, dataDirectory, { allowMissingDataCwd: true })
  if (binding) {
    if (Object.keys(binding).some(key => !['kind', 'id', 'field', 'purpose'].includes(key))) throw denied()
    // Only secret bindings can be resolved and injected by the mount path today.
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
export function createManagedMcpAdapter({ ctx, store, facts, approve, credential, serverName = 'managed', onFatal, load = createMcpClientLoader(ctx) }) {
  const toolPrefix = managedToolPrefix(serverName)
  return async function connect(input, signal) {
    const { request, binding, dataDirectory } = structuredClone(input)
    const controller = new AbortController()
    const registry = privateRegistry()
    signal.throwIfAborted()
    let gateway, fiber, closing, value, boundFields
    const boundKeys = new Set()
    let started = false
    const invalidated = new Error('Managed MCP authorization invalidated')
    function bind(fields, key) {
      boundFields = fields
      boundKeys.add(key)
      fields[key] = value
    }
    function release() {
      if (!closing) {
        signal.removeEventListener('abort', release)
        controller.abort()
        if (boundFields) for (const key of boundKeys) delete boundFields[key]
        value = undefined
        // Track gateway and fiber disposal separately so a transient failure can be
        // retried without re-closing the half that already shut down cleanly.
        const attempt = Promise.allSettled([
          Promise.resolve().then(() => gateway?.close()),
          Promise.resolve().then(() => fiber?.dispose()),
        ]).then(([http, client]) => {
          if (http.status === 'fulfilled') gateway = undefined
          if (client.status === 'fulfilled') fiber = undefined
          if (http.status === 'rejected' || client.status === 'rejected') {
            if (closing === attempt) closing = undefined
            throw denied()
          }
        })
        closing = attempt
        closing.catch(() => {})
      }
      return closing
    }
    signal.addEventListener('abort', release, { once: true })
    async function mountAccess() {
      for (let attempt = 0; attempt < 3; attempt++) {
        signal.throwIfAborted()
        controller.signal.throwIfAborted()
        const resolved = await store.resolveComponent(request.component, signal)
        if (!resolved) throw invalidated
        const config = await resolveManagedMcp(resolved, dataDirectory, { allowMissingDataCwd: !started, approvedTarget: request.target })
        const target = await targetOf(config)
        const record = (await store.list()).find(item => item.sourceId === resolved.component.owner)
        if (!record || record.fingerprint !== resolved.revision) throw invalidated
        const liveFacts = facts()
        const { session, enabled, terminated, subject, isolated, requestGeneration } = liveFacts
        if (enabled !== true || terminated === true) throw invalidated
        const expectedGeneration = requestGeneration ?? request.generation
        // A sibling Bot grant/revoke on the same source can bump `generation` while
        // `resolveManagedMcp`/`targetOf` hashes files outside the store lock; when
        // fingerprint still matches and `facts()` adopted the newer generation cleanly,
        // re-resolve instead of tearing down the healthy sibling mount.
        if (record.generation !== resolved.generation || resolved.generation !== expectedGeneration) {
          if (attempt < 2) continue
          throw invalidated
        }
        const hasGrant = required => {
          const original = { ...request, operation: required, generation: expectedGeneration }
          const current = { component: resolved.component.key, revision: resolved.revision, generation: resolved.generation,
            operation: required, target, purpose: request.purpose, subject, enabled, terminated }
          const baseSession = { ...session, intent: 'execute', readOnly: false, privacy: 'allowed', hardAllowed: true, memberAllowed: true }
          return record.grants.some(grant =>
            decidePluginAuthorization({ request: original, current, grant, session: baseSession }).decision === 'continue')
        }
        // DSH synchronizes tools during startup and can refresh them on list changes.
        // Both grants must remain live for the lifetime of either transport; reversible
        // session policy denials (readOnly, privacy, etc.) reject the call without teardown.
        if (!hasGrant('connect') || !hasGrant('tools/list')) throw invalidated
        if (isolated !== true || session.intent !== 'execute') throw denied()
        const allowed = required => {
          const original = { ...request, operation: required, generation: expectedGeneration }
          const current = { component: resolved.component.key, revision: resolved.revision, generation: resolved.generation,
            operation: required, target, purpose: request.purpose, subject, enabled, terminated }
          return record.grants.some(grant =>
            decidePluginAuthorization({ request: original, current, grant, session }).decision === 'continue')
        }
        if (!allowed('connect') || !allowed('tools/list')) throw denied()
        signal.throwIfAborted()
        controller.signal.throwIfAborted()
        return { config, allowed }
      }
      throw invalidated
    }
    async function check(operation, callSignal = controller.signal) {
      callSignal.throwIfAborted()
      // Transient read/I/O errors and single-operation grant misses must not tear down
      // the shared connection; only `invalidated` marks terminal authorization loss.
      const { config, allowed } = await mountAccess()
      callSignal.throwIfAborted()
      if (!allowed(operation)) throw denied()
      return config
    }
    async function authorize(operation, payload, callSignal = controller.signal, callId) {
      await check(operation, callSignal)
      if (await approve(structuredClone({ ...request, operation }), structuredClone(payload), callSignal, callId) !== true) throw denied()
      return check(operation, callSignal)
    }
    async function run(operation, payload, execute, abort, callId) {
      const callSignal = abort ? AbortSignal.any([controller.signal, abort]) : controller.signal
      try {
        const snapshot = structuredClone(payload)
        // connect already obtained one tools/list approval for mount-time discovery.
        if (operation === 'tools/list') await check(operation, callSignal)
        else await authorize(operation, snapshot, callSignal, callId)
        callSignal.throwIfAborted()
        const result = await execute(snapshot, { signal: callSignal })
        if (operation !== 'tools/list') await check(operation, callSignal)
        const leak = reflectsCredential(result, value, operation)
        // Full-length credential reflection tears down the shared mount; short
        // credential hits reject the call without aborting sibling calls.
        if (leak === 'full') throw invalidated
        if (leak === 'short') throw denied()
        return result
      } catch (error) {
        if (error === invalidated && !closing) {
          const closed = release().catch(() => {})
          if (operation !== 'tools/list' && onFatal) await Promise.resolve().then(() => onFatal()).catch(() => {})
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
      // authorize('connect') just verified both connect and tools/list via mountAccess().
      if (await approve(structuredClone({ ...request, operation: 'tools/list' }), {}, controller.signal) !== true) throw denied()
      const initial = await check('tools/list')
      const client = await load()
      controller.signal.throwIfAborted()
      if (initial.transport === 'streamable-http') {
        gateway = createGateway({ credential: id => id === serverName && !controller.signal.aborted ? initial : undefined,
          readOnly: () => facts().session.readOnly,
          onUnauthorized: () => false,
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
      let config = await check('connect')
      if (binding) {
        value = await credential(structuredClone(binding), structuredClone(request), controller.signal)
        if (!text(value) || value.includes('\0')) throw denied()
        config = await check('connect')
      }
      if (binding) assertBindingField(config, binding.field)
      if (gateway) {
        if (binding) {
          validateHeaderValue(binding.field, value)
          bind(initial.headers, binding.field)
        }
        config.url = gateway.urlFor(serverName)
        config.headers = gateway.headers()
      } else {
        await prepareManagedMcpCwd(config)
        controller.signal.throwIfAborted()
        delete config.cwdInData
        if (binding) {
          bind(config.env, binding.field)
          if (process.platform === 'win32') {
            for (const key of Object.keys(config.env)) {
              if (key.toLowerCase() === binding.field.toLowerCase()) bind(config.env, key)
            }
          }
        }
        const names = Object.keys(config.env).filter(key => key.toUpperCase() !== 'ELECTRON_RUN_AS_NODE' &&
          (!boundKeys.has(key) || key === binding.field) &&
          (config.env[key] !== '' || config.declared.includes(key)))
        delete config.declared
        const { command, args } = config.batch ?? config
        config.args = ['-e', launch, '--', JSON.stringify(names), config.batch ? 'batch' : 'native', command, ...args]
        delete config.batch
        config.command = process.execPath
        if (process.versions.electron) config.env.ELECTRON_RUN_AS_NODE = '1'
      }
      started = true
      const options = client.Config({ ...config, serverName, expandTemplates: false, reconnect: { enabled: false },
        failOnStartupError: true, startupTimeoutMs: 15000 })
      fiber = registry.context.plugin(client, options)
      await fiber.await()
      await check('connect')
      return {
        release,
        listTools: () => run('tools/list', {}, () => [...registry.tools.values()].filter(tool => tool.name.startsWith(toolPrefix))
          .map(tool => ({ name: tool.name.slice(toolPrefix.length), description: tool.description, inputSchema: structuredClone(tool.parameters) }))),
        listResources: (cursor, abort, callId) => run('resources/list', { method: 'resources/list', cursor }, registry.resource, abort, callId),
        call: (name, args, abort, callId) => isManagedToolAlias(serverName, name) ? run('tools/call:' + name, args, (body, exec) =>
          registry.tools.get(toolPrefix + name).execute(body, exec), abort, callId) : Promise.reject(denied()),
        read: (uri, abort, callId) => text(uri) ? run('resources/read:' + uri, { method: 'resources/read', uri }, registry.resource, abort, callId) : Promise.reject(denied()),
      }
    } catch {
      await release().catch(() => {})
      throw denied()
    }
  }
}
