import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { parsePluginSkill } from './preview-manifest.js'
import { decidePluginAuthorization } from '../feature-plugin-authorization.js'
import { isManagedPath } from './managed-path.js'

function unavailable() {
  throw new Error('Managed skill unavailable')
}

function parseSkill(id, bytes) {
  const parsed = parsePluginSkill(id, bytes)
  if (!parsed) unavailable()
  const { description, values: fields, content } = parsed
  if (['disableModelInvocation', 'modelInvocable', 'userInvocable'].some(key => fields.has(key))) unavailable()
  function flag(key, fallback) {
    if (!fields.has(key)) return fallback
    if (!['true', 'false'].includes(fields.get(key))) unavailable()
    return fields.get(key) === 'true'
  }
  return {
    description, content,
    invocation: Object.freeze({ modelInvocable: !flag('disable-model-invocation', false), userInvocable: flag('user-invocable', true) }),
  }
}

async function readFileChecked(path, signal) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.nlink !== 1 || relative(path, await realpath(path))) unavailable()
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const current = await file.stat()
    if (!current.isFile() || current.nlink !== 1 || current.ino !== stat.ino || current.dev !== stat.dev ||
      relative(path, await realpath(path))) unavailable()
    return await file.readFile({ signal })
  } finally {
    await file.close()
  }
}

export async function mountManagedSkill({ store, ctx, cwd, request, facts, signal, restricted = false, scriptExecutionAllowed = false, resourceTool }) {
  const scope = scopeOf(ctx)
  if (!scope || request?.subject?.kind !== 'bot' || request.operation !== 'skill.read' || request.target !== request.component) unavailable()
  const skills = ctx.skills
  request = Object.freeze({ ...request, subject: Object.freeze({ ...request.subject }) })
  const lifetime = new AbortController()
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  let hasScripts = false
  let unregister, removeProvider
  function dispose() {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    signal?.removeEventListener('abort', dispose)
    try { removeProvider?.() } finally { unregister?.() }
  }
  let mounting = true
  function authorize() {
    active.throwIfAborted()
    const liveFacts = facts(request)
    const { current, grant, session, requestGeneration } = liveFacts
    const expectedGeneration = requestGeneration ?? request.generation
    const activeRequest = expectedGeneration === request.generation ? request : { ...request, generation: expectedGeneration }
    const scriptsAllowed = typeof scriptExecutionAllowed === 'function' ? scriptExecutionAllowed(mounting) === true : scriptExecutionAllowed === true
    if (session?.intent !== 'execute' || decidePluginAuthorization({ request: activeRequest, current, grant, session }).decision !== 'continue' ||
      (hasScripts && (restricted || session.readOnly) && !scriptsAllowed)) unavailable()
    return expectedGeneration
  }
  async function resolve() {
    for (let attempt = 0; attempt < 3; attempt++) {
      authorize()
      const entry = await store.resolveComponent(request.component, active)
      const expectedGeneration = authorize()
      if (entry?.component.type !== 'skill' || entry.component.key !== request.component ||
        entry.revision !== request.revision) unavailable()
      if (entry.generation !== expectedGeneration) {
        if (attempt < 2) continue
        unavailable()
      }
      return entry
    }
    unavailable()
  }
  const resolvedEntry = await resolve()
  const { directory, component } = resolvedEntry
  const initialGrants = Array.isArray(resolvedEntry.grants)
    ? resolvedEntry.grants
    : (await store.list()).find(record => record.sourceId === component.owner)?.grants
  const initialFacts = facts(request)
  const { current, session } = initialFacts
  const initialRequest = initialFacts.requestGeneration === undefined || initialFacts.requestGeneration === request.generation
    ? request
    : { ...request, generation: initialFacts.requestGeneration }
  if (!initialGrants?.some(grant => decidePluginAuthorization({ request: initialRequest, current, grant, session }).decision === 'continue')) unavailable()
  const name = component.shortName
  const root = join(directory, 'skills', component.id)
  if (!await isManagedPath(root, true)) unavailable()
  hasScripts = (await readdir(root)).some(entry => entry.toLowerCase() === 'scripts')
  // A scoped winner hides every global candidate, regardless of rank. Check the
  // workspace alone before returning bytes, including through captured handles.
  const conflict = new Error('Workspace Skill already exists')
  async function checkWorkspace() {
    const catalog = await skills.snapshot({ cwd, signal: active })
    authorize()
    if (!catalog.complete) unavailable()
    if (catalog.skills.some(skill => skill.name === name)) {
      dispose()
      throw conflict
    }
  }
  async function load(path) {
    const before = await resolve()
    if (before.directory !== directory) unavailable()
    const bytes = await readFileChecked(join(root, path), active)
    const after = await resolve()
    if (after.directory !== directory) unavailable()
    await checkWorkspace()
    authorize()
    return bytes
  }
  const { description, invocation } = parseSkill(component.id, await load('SKILL.md'))
  const provider = 'managed-' + randomUUID()
  const resourceBase = Object.freeze({ kind: 'opaque',
    description: resourceTool ? `Call ${resourceTool} with the relative resource path.` : provider })
  const summary = { name, description, invocation, source: 'runtime', provider, resourceBase }
  async function read() {
    const { content } = parseSkill(component.id, await load('SKILL.md'))
    authorize()
    return { ...summary, content }
  }
  async function readResource(path) {
    if (typeof path !== 'string' || /[\\:\p{Cc}]/u.test(path) || /^scripts(?:\/|$)/iu.test(path) ||
      path.split('/').some(part => !part || /[. ]$/u.test(part))) unavailable()
    if (!invocation.modelInvocable && /^skill\.md$/iu.test(path)) unavailable()
    const bytes = await load(path)
    authorize()
    return bytes
  }
  const view = { scope, cwd, signal: active }
  const catalog = await skills.snapshot(view)
  if (!catalog.complete || catalog.skills.some(skill => skill.name === name)) unavailable()
  authorize()
  try {
    // DSH copies runtime definitions. Keep only a reference there and load the
    // body through a higher-priority scoped provider, even for direct get().
    unregister = skills.register({ ...summary, content: '' })
    const registered = (await skills.list(view)).find(skill => skill.name === name)
    if (registered?.provider !== provider) unavailable()
    authorize()
    removeProvider = skills.registerProvider(() => ({
      name: provider,
      list: async () => [{ ...summary, rank: 249, locator: provider }],
      async get(_candidate, options) {
        if (options.scope !== scope) return undefined
        try {
          return await read()
        } catch (error) {
          if (error === conflict) return skills.get(name, { cwd, signal: options.signal })
          return undefined
        }
      },
    }))
    signal?.addEventListener('abort', dispose, { once: true })
    const winner = (await skills.list(view)).find(skill => skill.name === name)
    if (winner?.provider !== provider) unavailable()
    authorize()
    await checkWorkspace()
    mounting = false
    ctx.effect(() => dispose)
    return { name, read, readResource, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}
