import { scopeOf } from '@deepseek-ai/dsh-scope'
import { mountManagedSkill } from './managed-skill.js'
import { createManagedMcpAdapter } from './managed-mcp.js'
import { isManagedToolAlias, managedToolPrefix } from '../../shared/managed-mcp-operations.js'
import { SENSITIVE_ENV_PATTERN } from './env.js'

const unavailable = () => new Error('Managed capability unavailable for this session')

export function addManagedCapabilities(library, managed) {
  const records = managed?.records() ?? []
  for (const record of records) {
    for (const { key, shortName, type, id, conflict } of record.components) {
      if ((type !== 'skill' && type !== 'mcp') || Object.hasOwn(library, shortName)) continue
      // Keep conflict names addressable so expand/detach skip them instead of throwing
      // 'No capability named ...' and blocking every other capability on the Bot.
      library[shortName] = {
        kind: type, name: shortName, description: record.packageId + ' / ' + id,
        managed: { sourceId: record.sourceId, component: key, generation: record.generation,
          ...(conflict ? { removed: true } : {}) },
      }
    }
  }
  for (const record of records) {
    for (const { key, shortName, type, id } of record.tombstones ?? []) {
      if ((type !== 'skill' && type !== 'mcp') || Object.hasOwn(library, shortName)) continue
      library[shortName] = { kind: type, name: shortName, description: record.packageId + ' / ' + id,
        managed: { sourceId: record.sourceId, component: key, generation: record.generation, removed: true } }
    }
  }
  return library
}

function grantFor(record, component, botId, operation) {
  return record?.grants.find(g => g.component === component && g.subject.kind === 'bot' &&
    g.subject.id === botId && g.operation === operation)
}

export function canSelectManaged(managed, item, botId) {
  if (item?.managed?.removed) return false
  const { sourceId, component } = item.managed
  const record = managed.records().find(r => r.sourceId === sourceId)
  return !!grantFor(record, component, botId, item.kind === 'skill' ? 'skill.read' : 'connect') &&
    managed.enabled(record, component, botId) && !managed.terminated(record)
}

export function managedMcpBinding(managed, item, botId) {
  if (item?.kind !== 'mcp' || !item.managed || !botId || !canSelectManaged(managed, item, botId)) return undefined
  const { sourceId, component } = item.managed
  const record = managed.records().find(r => r.sourceId === sourceId)
  return secretBinding(grantFor(record, component, botId, 'connect'))
}

function secretBinding(grant) {
  if (!grant || grant.purpose === 'anonymous') return undefined
  try {
    const [kind, id, field, purpose] = JSON.parse(grant.purpose)
    if (kind === 'secret') return { kind, id, field, purpose }
  } catch {}
  return undefined
}

function managedSession(rt, agent, botId, kind) {
  const id = agent.session.id
  const groupOwner = rt.groupOwners?.get(id)
  const taskOwner = rt.taskOwners?.get(id)
  const roomId = typeof groupOwner === 'string' ? groupOwner : (groupOwner?.roomId ?? taskOwner?.roomId)
  const room = roomId ? rt.roomOf(roomId) : undefined
  const bot = rt.botOf(botId)
  const recipient = (typeof groupOwner === 'object' ? groupOwner?.botId : undefined) ?? taskOwner?.botId ?? rt.selfOf(id)
  const permission = room?.permission ?? bot?.permission
  const presets = rt.ctx.get?.('permissionPresets')
  const preset = permission && permission !== 'review' ? presets?.resolve?.(permission) : undefined
  const sandbox = rt.ctx.get?.('sandboxPolicy')?.resolve?.({ session: agent.session })
  const readOnly = permission === 'read-only' || preset?.sandbox === 'read-only' || sandbox?.mode === 'read-only'
  const isolated = !!scopeOf(agent.ctx) && scopeOf(agent.ctx) !== scopeOf(rt.ctx)
  const live = isolated && !!bot && rt.isBotSession(id) && rt.selfOf(id) === botId &&
    recipient === botId && (!roomId || !!room) && !rt.pastOwners?.has(id) &&
    rt.readOnly() === undefined && !rt.inScheduledCheck?.()
  const privateBot = bot?.private === true
  return {
    intent: 'execute', channel: 'bot', recipient, readOnly,
    group: room?.permission ? 'allow' : 'inherit', memberAllowed: !!bot,
    privacy: privateBot && (room || kind === 'mcp') ? 'blocked' : 'allowed',
    hardAllowed: live && !(readOnly && kind === 'mcp'),
  }
}

export function managedGrantSignature(managed, item, botId) {
  if (!item?.managed || !botId) return null
  const { sourceId, component } = item.managed
  const record = managed?.records?.().find(r => r.sourceId === sourceId)
  if (!record || !managed.enabled(record, component, botId) || managed.terminated(record)) return null
  const matching = record.grants
    .filter(g => g.component === component && g.subject.kind === 'bot' && g.subject.id === botId)
    .map(g => JSON.stringify([g.operation, g.target, g.purpose]))
    .sort()
  if (!matching.length) return null
  return JSON.stringify([record.fingerprint, matching])
}

// One lifetime per leaf in the Agent's existing mount map, shared by all pack paths.
export function startManagedMount(rt, agent, botId, item, load, currentMount, onFatal) {
  const managed = rt.plugins.managed
  const { store } = managed
  const { component, sourceId, generation } = item.managed
  const recordOf = () => managed.records().find(r => r.sourceId === sourceId)
  const record = recordOf()
  const skill = item.kind === 'skill'
  const request = grantFor(record, component, botId, skill ? 'skill.read' : 'connect')
  if (item.managed.removed || !request || request.generation !== generation) throw unavailable()
  const initialGrantSig = managedGrantSignature(managed, item, botId)
  if (!initialGrantSig) throw unavailable()
  let activeGeneration = generation
  let invalidated = false
  const canAdopt = live => {
    if (invalidated || !live || live.fingerprint !== record.fingerprint || managed.terminated(live) ||
      !managed.enabled(live, component, botId) || managedGrantSignature(managed, item, botId) !== initialGrantSig) {
      invalidated = true
      return false
    }
    activeGeneration = live.generation
    return true
  }
  const controller = new AbortController()
  const { signal } = controller
  const removers = new Set()
  const registered = new Set()
  let handle, binding
  // Standing Full-access policy during mount; live reads still re-check active turn.
  const executorAllowed = (mountingSkill = false) =>
    rt.isFullAccessSession?.(agent, { requireTurn: !mountingSkill, mountingSkill }) === true &&
    !rt.isLocalAgentSession?.(agent.session.id)
  function facts() {
    signal.throwIfAborted()
    const live = recordOf()
    const session = managedSession(rt, agent, botId, item.kind)
    if (!invalidated && live && live.generation !== activeGeneration) canAdopt(live)
    const enabled = !invalidated && !!live && currentMount() && live.generation === activeGeneration &&
      live.fingerprint === record.fingerprint &&
      managed.enabled(live, component, botId) && (!binding || rt.canUseSecret(binding.id, botId))
    if (!enabled) invalidated = true
    const terminated = !live || managed.terminated(live)
    const subject = { kind: 'bot', id: botId }
    return { session, enabled, terminated, subject, isolated: session.hardAllowed,
      requestGeneration: activeGeneration,
      grant: grantFor(live, component, botId, request.operation) ?? null,
      current: { ...request, subject, generation: live?.generation, revision: live?.fingerprint, enabled, terminated } }
  }
  async function approve({ operation }, payload, abort, callId) {
    const redact = value => rt.redactSecrets?.(value) ?? value
    const sensitive = /^(?:proxy-authorization|authorization|cookie|set-cookie|x-api-key|clientSecret|refreshToken|accessToken|apiKey|privateKey)$/i
    const redactArguments = value => {
      if (Array.isArray(value)) return value.map(redactArguments)
      if (value && typeof value === 'object') {
        const fields = Object.entries(value).map(([key, child]) =>
          [redact(key), SENSITIVE_ENV_PATTERN.test(key) || sensitive.test(key) ? '[secret]' : redactArguments(child)])
        const result = Object.fromEntries(fields)
        if (Object.keys(result).length !== fields.length) throw unavailable()
        return result
      }
      return typeof value === 'string' ? redact(value) : value
    }
    const detail = payload === undefined ? undefined : JSON.stringify(redactArguments(payload), null, 2)
    // Never ask a user to approve arguments that were truncated or omitted from the card.
    if (detail !== undefined && Buffer.byteLength(detail) > 64 * 1024) return false
    const result = await rt.requestActionApproval({ agent, toolName: 'plugin_manager', signal: abort, callId,
      reason: 'Allow ' + item.name + ' / ' + operation + ' for ' + botId + '?' },
    { kind: 'plugin', action: operation, target: request.target, ...(detail !== undefined && { managedArguments: detail }) },
    { requireTurn: false })
    return !abort.aborted && result === 'allowed-once'
  }
  function toolsServiceOf() {
    const viaGet = agent.ctx.get?.('tools')
    if (viaGet) return viaGet
    try { return agent.ctx.tools } catch { return undefined }
  }
  function registerNamed(fullName, description, parameters, run, shortName = fullName) {
    signal.throwIfAborted()
    const toolsService = toolsServiceOf()
    if (!toolsService?.register) throw unavailable()
    const remove = toolsService.register({ name: fullName,
      description: description ?? shortName, parameters,
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        signal.throwIfAborted()
        if (exec?.agent !== agent) throw unavailable()
        exec.signal?.throwIfAborted()
        const result = await run(args, exec.signal, exec.callId)
        signal.throwIfAborted()
        exec.signal?.throwIfAborted()
        return result
      } })
    removers.add(remove)
    registered.add(shortName)
  }
  function register(name, description, parameters, run) {
    registerNamed(managedToolPrefix(item.name) + name, description, parameters, run, name)
  }
  async function mount() {
    if (skill) {
      const cwd = await rt.ctx.get?.('workingDirectory')?.ensure?.(agent, signal) ?? agent.session.cwd
      if (!cwd) throw unavailable()
      const resourceTool = 'managed_skill__' + item.name.replaceAll('-', '_') + '__read_resource'
      handle = await mountManagedSkill({ store, ctx: agent.ctx, cwd, request, facts, signal,
        restricted: true, scriptExecutionAllowed: executorAllowed, resourceTool })
      if (toolsServiceOf()?.register) {
        registerNamed(resourceTool, 'Read a bundled resource for the ' + item.name + ' skill.',
          { type: 'object', required: ['path'], properties: { path: { type: 'string' } } },
          async ({ path }) => {
            const bytes = await handle.readResource(path)
            const content = bytes.toString('utf8')
            return !content.includes('\0') && Buffer.from(content).equals(bytes) ? { text: content } : { base64: bytes.toString('base64') }
          })
      }
      return
    }
    if (request.purpose !== 'anonymous') {
      binding = secretBinding(request)
      if (!binding) throw unavailable()
    }
    const connect = createManagedMcpAdapter({ ctx: agent.ctx, store, facts, approve, load, serverName: item.name, onFatal,
      credential: ({ id }) => rt.canUseSecret(id, botId) ? rt.secretValue(id) : undefined })
    const dataDirectory = await managed.resolveDataDirectory(record, botId)
    handle = await connect({ request, binding, dataDirectory }, signal)
    const allowed = op => grantFor(record, component, botId, op)
    const tools = await handle.listTools()
    for (const tool of tools) {
      if (!isManagedToolAlias(item.name, tool.name) || !allowed('tools/call:' + tool.name)) continue
      register(tool.name, tool.description, tool.inputSchema, (args, abort, callId) => handle.call(tool.name, args, abort, callId))
    }
    const resources = record.grants.filter(g => g.subject.kind === 'bot' && g.subject.id === botId &&
      g.component === component && g.operation.startsWith('resources/read:')).map(g => g.operation.slice(15))
    if (allowed('resources/list') && !registered.has('list_resources')) {
      register('list_resources', 'List resources', { type: 'object', properties: { cursor: { type: 'string' } } }, (args, abort, callId) => handle.listResources(args.cursor, abort, callId))
    }
    if (resources.length && !registered.has('read_resource')) {
      register('read_resource', 'Read an approved resource', { type: 'object', required: ['uri'],
        properties: { uri: { type: 'string', enum: resources } } }, (args, abort, callId) => handle.read(args.uri, abort, callId))
    }
  }
  const ready = mount()
  let disposed = false
  async function dispose() {
    controller.abort()
    if (disposed) return
    // Cordis disposers are single-use: remove them from the set before awaiting so a
    // failed or repeated call never re-invokes a dead scope's unregister callback.
    const activeRemovers = [...removers]
    for (const remove of activeRemovers) removers.delete(remove)
    const pending = Promise.allSettled(activeRemovers.map(async remove => {
      try {
        await remove()
      } catch (error) {
        if (error?.code !== 'INACTIVE_EFFECT') rt.warn?.('ds-bot: managed tool unregistration failed')
      }
    }))
    await ready.catch(() => {})
    try {
      if (handle) await (skill ? handle.dispose() : handle.release())
      disposed = true
    } finally {
      await pending
    }
  }
  return { await: () => ready, dispose, canAdopt }
}
