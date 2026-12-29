import { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { validateHeaderValue } from 'node:http'
import { createGateway } from '../connectors/gateway.js'
import { decidePluginAuthorization } from '../feature-plugin-authorization.js'
import { createMcpClientLoader } from '../mcp-client-loader.js'
import { assertBindingField, resolveManagedMcp } from './managed-mcp-config.js'
import { createManagedMcpStdio } from './managed-mcp-stdio.js'

const denied = () => new Error('Managed MCP unavailable or authorization expired')
const text = value => typeof value === 'string' && value.trim() !== ''

const executableHashCache = new Map()
const MAX_EXECUTABLE_HASH_CACHE = 64

async function executableSha256(command) {
  const info = await stat(command)
  const key = JSON.stringify([command, info.dev, info.ino, info.size, info.mtimeMs])
  const cached = executableHashCache.get(key)
  if (cached !== undefined) return cached
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(command)) hash.update(chunk)
  const digest = hash.digest('hex')
  if (executableHashCache.size >= MAX_EXECUTABLE_HASH_CACHE) {
    executableHashCache.delete(executableHashCache.keys().next().value)
  }
  executableHashCache.set(key, digest)
  return digest
}

async function targetOf(config) {
  if (config.transport === 'streamable-http') return config.url
  const digest = await executableSha256(config.command)
  return JSON.stringify([config.command, digest, config.cwd, config.env.PLUGIN_DATA])
}

// Only host-selected references cross this boundary. Neither preview nor grants contain values.
export async function describeManagedMcp(store, component, dataDirectory, binding) {
  const resolved = await store.resolveComponent(component)
  if (!resolved) throw denied()
  const config = await resolveManagedMcp(resolved, dataDirectory)
  if (binding) {
    if (Object.keys(binding).some(key => !['kind', 'id', 'field', 'purpose'].includes(key))) throw denied()
    if (!['secret', 'connector'].includes(binding.kind) || !text(binding.id) || !text(binding.purpose)) throw denied()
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
export function createManagedMcpAdapter({ ctx, store, facts, approve, credential, load = createMcpClientLoader(ctx) }) {
  return async function connect(input, signal) {
    const { request, binding, dataDirectory } = structuredClone(input)
    const controller = new AbortController()
    const registry = privateRegistry()
    signal.throwIfAborted()
    let gateway, stdio, fiber, unwatch, closing, value, boundFields
    function release() {
      if (!closing) {
        // Publish the shared close promise before abort listeners can re-enter release().
        closing = Promise.resolve().then(async () => {
          const results = await Promise.allSettled([gateway?.close(), stdio?.close(), fiber?.dispose()])
          if (results.some(result => result.status === 'rejected')) throw denied()
        })
        signal.removeEventListener('abort', release)
        unwatch?.()
        controller.abort()
        if (boundFields) delete boundFields[binding.field]
        value = undefined
        closing.catch(() => {})
      }
      return closing
    }
    signal.addEventListener('abort', release, { once: true })
    function checkSession() {
      const { session } = facts()
      if (session.intent !== 'execute' || session.privacy === 'share') throw denied()
    }
    async function connectionFacts() {
      try {
        signal.throwIfAborted()
        controller.signal.throwIfAborted()
        checkSession()
        const resolved = await store.resolveComponent(request.component, signal)
        if (!resolved) throw denied()
        const config = await resolveManagedMcp(resolved, dataDirectory)
        const target = await targetOf(config)
        const record = (await store.list()).find(item => item.sourceId === resolved.component.owner)
        if (!record || record.generation !== resolved.generation || record.fingerprint !== resolved.revision) throw denied()
        const { session, enabled, terminated, subject, isolated } = facts()
        if (isolated !== true || session.intent !== 'execute') throw denied()
        const allowed = operation => {
          const current = { component: resolved.component.key, revision: resolved.revision, generation: resolved.generation,
            operation, target, purpose: request.purpose, subject, enabled, terminated }
          return record.grants.some(grant =>
            decidePluginAuthorization({ request: { ...request, operation }, current, grant, session }).decision === 'continue')
        }
        // DSH can refresh the private registry at any time, so discovery must stay granted.
        if (!allowed('connect') || !allowed('tools/list')) throw denied()
        signal.throwIfAborted()
        controller.signal.throwIfAborted()
        return { config, session, allowed }
      } catch {
        await release()
        throw denied()
      }
    }
    async function check(operation) {
      const { config, session, allowed } = await connectionFacts()
      // DSH's registered tool definitions do not preserve MCP read-only annotations.
      if (session.readOnly && operation.startsWith('tools/call:')) throw denied()
      if (operation !== 'connect' && operation !== 'tools/list' && !allowed(operation)) throw denied()
      return config
    }
    async function authorize(operation, payload) {
      await check(operation)
      let approved, config
      try {
        approved = await approve(structuredClone({ ...request, operation }), structuredClone(payload), controller.signal)
      } finally {
        config = await check(operation)
      }
      if (approved !== true) throw denied()
      return config
    }
    async function run(operation, payload, execute) {
      try {
        const snapshot = structuredClone(payload)
        await authorize(operation, snapshot)
        let result
        try {
          result = await execute(snapshot, { signal: controller.signal })
        } finally {
          await check(operation)
        }
        try {
          // Defense-in-depth against accidental plaintext (or basic URL/base64-encoded)
          // credential reflection; not a full exfiltration boundary against malicious servers.
          if (value) {
            const needles = [value]
            if (value.length >= 6) {
              const encoded = encodeURIComponent(value)
              if (encoded !== value) needles.push(encoded)
              needles.push(Buffer.from(value, 'utf8').toString('base64'))
            }
            JSON.stringify(result, (key, part) => {
              if (needles.some(needle => key.includes(needle) || (typeof part === 'string' && part.includes(needle)))) {
                throw denied()
              }
              return part
            })
          }
        } catch {
          await release()
          throw denied()
        }
        return result
      } catch {
        throw denied()
      }
    }
    try {
      if (request.operation !== 'connect') throw denied()
      checkSession()
      const summary = await describeManagedMcp(store, request.component, dataDirectory, binding)
      if (summary.purpose !== request.purpose) throw denied()
      await authorize('connect')
      const initial = await authorize('tools/list', {})
      const client = await load()
      controller.signal.throwIfAborted()
      const serverName = 'managed'
      const hasStatusApi = typeof client.connectionStatusOf === 'function' || typeof client.McpClientHost === 'function'
      if (initial.transport === 'streamable-http') {
        if (!hasStatusApi) throw denied()
        gateway = createGateway({ credential: id => id === serverName && !controller.signal.aborted ? initial : undefined,
          onTransportLoss: release,
          sessionRecovery: () => isCurrent => { if (isCurrent()) void release() },
          readOnly: () => false,
          onUnauthorized: () => false,
          unauthorizedMessage: 'The managed plugin MCP server rejected the credentials.',
          beforeForward: async (url, path, method, body) => {
            if (path !== '/' || url !== initial.url) throw denied()
            await check('connect')
            if (method === 'POST' && facts().session.readOnly) {
              const rpc = JSON.parse(body.toString('utf8'))
              if (Array.isArray(rpc) || rpc?.method === 'tools/call') throw denied()
            }
          } })
        await gateway.listen(controller.signal)
      }
      await check('connect')
      if (binding) {
        value = await credential(structuredClone(binding), structuredClone(request), controller.signal)
        if (!text(value) || value.includes('\0')) throw denied()
      }
      let config = await check('connect')
      if (binding) assertBindingField(config, binding.field)
      if (gateway) {
        if (binding) {
          validateHeaderValue(binding.field, value)
          boundFields = initial.headers
          boundFields[binding.field] = value
        }
        config.url = gateway.urlFor(serverName)
        config.headers = gateway.headers()
      } else {
        if (binding) {
          boundFields = config.env
          boundFields[binding.field] = value
        }
        stdio = createManagedMcpStdio(config, binding?.field)
        config = await stdio.launcher()
        controller.signal.throwIfAborted()
      }
      const options = client.Config({ ...config, serverName, expandTemplates: false, reconnect: { enabled: false },
        failOnStartupError: true, startupTimeoutMs: 15000 })
      let status
      if (typeof client.connectionStatusOf === 'function') {
        fiber = registry.context.plugin(client, options)
        await fiber.await()
        status = client.connectionStatusOf(fiber)
      } else if (typeof client.McpClientHost === 'function') {
        const host = new client.McpClientHost(registry.context)
        fiber = host.mount(options)
        status = await fiber.ready
      } else {
        fiber = registry.context.plugin(client, options)
        await fiber.await()
      }
      controller.signal.throwIfAborted()
      if (stdio) stdio.watch(release)
      else if (!status) throw denied()
      if (status) {
        const unsubscribe = status.onChange(({ state }) => { if (state !== 'connected') void release() })
        if (controller.signal.aborted) {
          unsubscribe?.()
          throw denied()
        }
        unwatch = unsubscribe
        if (status.current().state !== 'connected') throw denied()
      }
      await check('connect')
      return {
        release,
        listTools: async () => {
          const tools = await run('tools/list', {}, () => Array.from(registry.tools.values(), tool => ({
            name: tool.name.slice('mcp__managed__'.length), description: tool.description, inputSchema: structuredClone(tool.parameters),
          })))
          return facts().session.readOnly ? [] : tools
        },
        listResources: cursor => run('resources/list', { method: 'resources/list', cursor }, registry.resource),
        call: (name, args) => text(name) ? run('tools/call:' + name, args, (body, exec) =>
          registry.tools.get('mcp__managed__' + name).execute(body, exec)) : Promise.reject(denied()),
        read: uri => text(uri) ? run('resources/read:' + uri, { method: 'resources/read', uri }, registry.resource) : Promise.reject(denied()),
      }
    } catch {
      await release()
      throw denied()
    }
  }
}
