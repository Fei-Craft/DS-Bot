import { isManagedToolName } from '../../shared/managed-operation.js'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { mountManagedSkill } from './managed-skill.js'
import { createManagedMcpAdapter } from './managed-mcp.js'
import { SENSITIVE_ENV_PATTERN } from './env.js'

const unavailable = () => new Error('Managed capability unavailable for this session')

export function addManagedCapabilities(library, managed) {
  for (const record of managed?.records() ?? []) {
    // Keep stale names addressable for detach without making them executable.
    const removed = new Set(record.tombstones)
    for (const component of [...record.components, ...removed]) {
      const { key, shortName, type, id, conflict } = component
      if (Object.hasOwn(library, shortName)) continue
      const unavailable = !!conflict || removed.has(component)
      library[shortName] = {
        kind: type, name: shortName, description: record.packageId + ' / ' + id,
        managed: { sourceId: record.sourceId, component: key, generation: record.generation, ...(unavailable && { unavailable: true }) },
      }
    }
  }
  return library
}

function grantFor(record, component, botId, operation) {
  return record?.grants.find(g => g.component === component && g.subject.kind === 'bot' &&
    g.subject.id === botId && g.operation === operation)
}

function bindingFor(request) {
  if (!request || request.purpose === 'anonymous') return undefined
  const [kind, id, field, purpose] = JSON.parse(request.purpose)
  if (kind !== 'secret') throw unavailable()
  return { kind, id, field, purpose }
}

export function managedSecretName(managed, item, botId) {
  const { sourceId, component } = item.managed
  const record = managed.records().find(r => r.sourceId === sourceId)
  return bindingFor(grantFor(record, component, botId, 'connect'))?.id
}

export function canSelectManaged(managed, item, botId) {
  const { sourceId, component } = item.managed
  const record = managed.records().find(r => r.sourceId === sourceId)
  return !!grantFor(record, component, botId, item.kind === 'skill' ? 'skill.read' : 'connect') &&
    managed.enabled(record, component, botId) && !managed.terminated(record)
}

function managedSession(rt, agent, botId, kind) {
  const id = agent.session.id
  const owner = rt.groupOwners?.get(id) ?? rt.taskOwners?.get(id)
  const roomId = typeof owner === 'string' ? owner : owner?.roomId
  const room = roomId ? rt.roomOf(roomId) : undefined
  const bot = rt.botOf(botId)
  const recipient = owner?.botId ?? rt.selfOf(id)
  const permission = room?.permission ?? bot?.permission
  const presets = rt.ctx.get?.('permissionPresets')
  let preset
  let sandbox
  let resolveFailed = false
  try {
    preset = permission && permission !== 'review' ? presets?.resolve?.(permission) : undefined
    sandbox = rt.ctx.get?.('sandboxPolicy')?.resolve?.({ session: agent.session })
  } catch {
    resolveFailed = true
  }
  const readOnly = resolveFailed || permission === 'read-only' || preset?.sandbox === 'read-only' || sandbox?.mode === 'read-only'
  const isolated = !!scopeOf(agent.ctx) && scopeOf(agent.ctx) !== scopeOf(rt.ctx)
  const live = !resolveFailed && isolated && !!bot && rt.isBotSession(id) && rt.selfOf(id) === botId &&
    recipient === botId && (roomId === undefined || !!room) && !rt.pastOwners?.has(id) &&
    rt.readOnly() === undefined && !rt.inScheduledCheck?.()
  const privateBot = bot?.private === true
  return {
    intent: 'execute', channel: 'bot', recipient, readOnly,
    group: room?.permission ? 'allow' : 'inherit', memberAllowed: !!bot,
    privacy: privateBot && (room || kind === 'mcp') ? 'blocked' : 'allowed',
    hardAllowed: live && !(readOnly && kind === 'mcp'),
  }
}

export function managedMountPolicy(rt, agent, botId, item) {
  const session = managedSession(rt, agent, botId, item.kind)
  const eligible = session.hardAllowed && session.privacy === 'allowed'
  const fullAccess = item.kind === 'skill' && rt.isFullAccessSession?.(agent, { requireTurn: false }) === true && !rt.isLocalAgentSession?.(agent.session.id)
  return { eligible, readOnly: session.readOnly, privacy: session.privacy, fullAccess }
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
  if (item.managed.unavailable || !request || request.generation !== generation) throw unavailable()
  const controller = new AbortController()
  const { signal } = controller
  const removers = new Set()
  let handle, binding
  // Standing Full-access policy rather than an open-turn check: idle mounts (startup
  // prewarm, post-turn reconcile) must not latch scripts off and tear down at turn/end.
  const executorAllowed = () => rt.isFullAccessSession?.(agent, { requireTurn: false }) === true && !rt.isLocalAgentSession?.(agent.session.id)
  const scripts = skill && executorAllowed()
  function facts() {
    signal.throwIfAborted()
    const live = recordOf()
    const session = managedSession(rt, agent, botId, item.kind)
    const enabled = !!live && (!scripts || executorAllowed()) && currentMount() && live.generation === generation &&
      managed.enabled(live, component, botId) && (!binding || rt.canUseSecret(binding.id, botId))
    const terminated = !live || managed.terminated(live)
    const subject = { kind: 'bot', id: botId }
    return { session, enabled, terminated, subject, isolated: session.hardAllowed,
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
    // The card can fold the JSON, but approval must never cover an omitted section.
    if (detail !== undefined && Buffer.byteLength(detail) > 64 * 1024) return false
    const result = await rt.requestActionApproval({ agent, toolName: 'plugin_manager', signal: abort, callId,
      reason: 'Allow ' + item.name + ' / ' + operation + ' for ' + botId + '?' },
    { kind: 'plugin', action: operation, target: request.target, ...(detail !== undefined && { managedArguments: detail }) },
    { requireTurn: false })
    return !abort.aborted && result === 'allowed-once'
  }
  function register(name, description, parameters, run) {
    signal.throwIfAborted()
    const remove = agent.ctx.tools.register({ name,
      description: description ?? name, parameters,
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
  }
  async function mount() {
    if (skill) {
      const cwd = await rt.ctx.get?.('workingDirectory')?.ensure?.(agent, signal) ?? agent.session.cwd
      if (!cwd) throw unavailable()
      const resourceTool = 'managed_skill__' + item.name.replaceAll('-', '_') + '__read_resource'
      handle = await mountManagedSkill({ store, ctx: agent.ctx, cwd, request, facts, signal,
        restricted: true, scriptExecutionAllowed: executorAllowed, resourceTool })
      register(resourceTool, 'Read a bundled resource for the ' + item.name + ' skill.',
        { type: 'object', required: ['path'], properties: { path: { type: 'string' } } },
        async ({ path }) => {
          const bytes = await handle.readResource(path)
          const text = bytes.toString('utf8')
          return !text.includes('\0') && Buffer.from(text).equals(bytes) ? { text } : { base64: bytes.toString('base64') }
        })
      return
    }
    const registerMcp = (name, ...args) => register('mcp__' + item.name + '__' + name, ...args)
    binding = bindingFor(request)
    const connect = createManagedMcpAdapter({ ctx: agent.ctx, store, facts, approve, load, onFatal,
      credential: ({ id }) => rt.canUseSecret(id, botId) ? rt.secretValue(id) : undefined })
    handle = await connect({ request, binding, dataDirectory: managed.dataDirectory(record, botId) }, signal)
    const allowed = op => grantFor(record, component, botId, op)
    const tools = (await handle.listTools()).filter(tool =>
      allowed('tools/call:' + tool.name) && isManagedToolName(tool.name))
    for (const tool of tools) {
      registerMcp(tool.name, tool.description, tool.inputSchema, (args, active, callId) => handle.call(tool.name, args, active, callId))
    }
    const resources = record.grants.filter(g => g.subject.kind === 'bot' && g.subject.id === botId &&
      g.component === component && g.operation.startsWith('resources/read:')).map(g => g.operation.slice(15))
    if (allowed('resources/list') && !tools.some(t => t.name === 'list_resources')) {
      registerMcp('list_resources', 'List resources', { type: 'object', properties: { cursor: { type: 'string' } } }, (args, active, callId) => handle.listResources(args.cursor, active, callId))
    }
    if (resources.length && !tools.some(t => t.name === 'read_resource')) {
      registerMcp('read_resource', 'Read an approved resource', { type: 'object', required: ['uri'],
        properties: { uri: { type: 'string', enum: resources } } }, (args, active, callId) => handle.read(args.uri, active, callId))
    }
  }
  const ready = mount()
  async function dispose() {
    controller.abort()
    const pending = Promise.all(Array.from(removers, async remove => {
      // Cordis disposers are single-use, even if the Agent scope already ended.
      removers.delete(remove)
      try {
        await remove()
      } catch (error) {
        if (error?.code !== 'INACTIVE_EFFECT') rt.warn('ds-bot: managed tool unregistration failed')
      }
    }))
    await ready.catch(() => {})
    if (handle) await (skill ? handle.dispose() : handle.release())
    await pending
  }
  return { await: () => ready, dispose }
}
