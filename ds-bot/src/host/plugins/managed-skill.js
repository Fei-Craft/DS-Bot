import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { parsePluginSkill } from './preview-manifest.js'
import { decidePluginAuthorization } from '../feature-plugin-authorization.js'

const WORKSPACE_SHADOW = Symbol('workspace-shadow')

function unavailable() {
  throw new Error('Managed skill unavailable')
}

function workspaceShadow() {
  return Object.assign(new Error('Workspace Skill already exists'), { [WORKSPACE_SHADOW]: true })
}

function parseSkill(id, bytes) {
  const parsed = parsePluginSkill(id, bytes)
  if (!parsed) unavailable()
  const { description, values: fields, content } = parsed
  return {
    description, content,
    invocation: Object.freeze({ modelInvocable: fields.get('disable-model-invocation') !== 'true', userInvocable: fields.get('user-invocable') !== 'false' }),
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

export async function mountManagedSkill({ store, ctx, cwd, request, facts, signal, restricted = false, scriptExecutionAllowed = false }) {
  const scope = scopeOf(ctx)
  if (!scope || request?.subject?.kind !== 'bot' || request.operation !== 'skill.read' || request.target !== request.component) unavailable()
  const skills = ctx.skills
  request = Object.freeze({ ...request, subject: Object.freeze({ ...request.subject }) })
  const lifetime = new AbortController()
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  let hasScripts = false
  let removeProvider
  let stopEffect
  function dispose() {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    signal?.removeEventListener('abort', dispose)
    stopEffect?.()
    stopEffect = null
    removeProvider?.()
  }
  function authorize() {
    active.throwIfAborted()
    const { current, grant, session } = facts(request)
    if (session?.intent !== 'execute' || decidePluginAuthorization({ request, current, grant, session }).decision !== 'continue' ||
      (hasScripts && (restricted || session.readOnly) && scriptExecutionAllowed !== true)) unavailable()
  }
  function lookup(options) {
    if (options !== undefined && (options === null || typeof options !== 'object')) {
      throw new TypeError('Invalid managed skill lookup options')
    }
    const opts = options ?? {}
    return { cwd: opts.cwd ?? cwd, signal: opts.signal ? AbortSignal.any([active, opts.signal]) : active }
  }
  async function resolve({ signal } = lookup()) {
    signal.throwIfAborted()
    authorize()
    const entry = await store.resolveComponent(request.component, signal)
    signal.throwIfAborted()
    authorize()
    if (entry?.component.type !== 'skill' || entry.component.key !== request.component ||
      entry.revision !== request.revision || entry.generation !== request.generation) unavailable()
    return entry
  }
  const { directory, component } = await resolve()
  const owner = (await store.list()).find(record => record.sourceId === component.owner)
  const { current, session } = facts(request)
  if (!owner?.grants.some(grant => decidePluginAuthorization({ request, current, grant, session }).decision === 'continue')) unavailable()
  const name = component.shortName
  const root = join(directory, 'skills', component.id)
  hasScripts = (await readdir(root)).some(entry => entry.toLowerCase() === 'scripts')
  // A scoped winner hides every global candidate, regardless of rank. Check the
  // workspace alone before returning bytes, including through captured handles.
  async function checkWorkspace(call = lookup()) {
    const catalog = await skills.snapshot(call)
    call.signal.throwIfAborted()
    authorize()
    if (!catalog.complete) unavailable()
    if (catalog.skills.some(skill => skill.name === name)) {
      // The same scope can still use this mount from other workspaces.
      throw workspaceShadow()
    }
  }
  async function load(path, call = lookup()) {
    const before = await resolve(call)
    if (before.directory !== directory) unavailable()
    const bytes = await readFileChecked(join(root, path), call.signal)
    const after = await resolve(call)
    if (after.directory !== directory) unavailable()
    await checkWorkspace(call)
    authorize()
    return bytes
  }
  const { description, invocation } = parseSkill(component.id, await load('SKILL.md'))
  const provider = 'managed-' + randomUUID()
  const resourceBase = Object.freeze({ kind: 'opaque', description: provider })
  const summary = { name, description, invocation, source: 'runtime', provider, resourceBase }
  async function read(call = lookup()) {
    const { content } = parseSkill(component.id, await load('SKILL.md', call))
    authorize()
    call.signal.throwIfAborted()
    return { ...summary, content }
  }
  async function readResource(path, options) {
    if (typeof path !== 'string' || /[\\:\p{Cc}]/u.test(path) || /^scripts(?:\/|$)/iu.test(path) ||
      path.split('/').some(part => !part || /[. ]$/u.test(part))) unavailable()
    const call = lookup(options)
    const bytes = await load(path, call)
    authorize()
    call.signal.throwIfAborted()
    return bytes
  }
  const view = { scope, cwd, signal: active }
  if ((await skills.list(view)).some(skill => skill.name === name)) unavailable()
  authorize()
  try {
    removeProvider = skills.registerProvider(() => ({
      name: provider,
      async list(options) {
        if (options.scope !== scope) return []
        // DSH caches complete observations. Session facts and store grants
        // can change without notifying the registry.
        const observation = { candidates: [], complete: false }
        try {
          authorize()
          const call = lookup(options)
          await checkWorkspace(call)
          if ((await resolve(call)).directory === directory) {
            observation.candidates.push({ ...summary, rank: 250, locator: provider })
          }
        } catch {
          options.signal?.throwIfAborted()
        }
        return observation
      },
      async get(_candidate, options) {
        if (options.scope !== scope) return undefined
        try {
          return await read(lookup(options))
        } catch (error) {
          options.signal?.throwIfAborted()
          // Only fall back to an unscoped workspace Skill when a same-name
          // workspace Skill shadowed this mount; revocation/disposal fails closed.
          if (error?.[WORKSPACE_SHADOW] && !lifetime.signal.aborted) {
            return skills.get(name, { cwd: options.cwd ?? cwd, signal: options.signal })
          }
          return undefined
        }
      },
    }))
    signal?.addEventListener('abort', dispose, { once: true })
    const winner = (await skills.list(view)).find(skill => skill.name === name)
    if (winner?.provider !== provider) unavailable()
    authorize()
    await checkWorkspace()
    stopEffect = ctx.effect(() => dispose)
    return { name, read: async options => read(lookup(options)), readResource, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}
