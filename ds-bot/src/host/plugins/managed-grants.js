import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, realpath, rmdir } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { decidePluginAuthorization, nextPluginGeneration } from '../feature-plugin-authorization.js'
import { describeManagedMcp } from './managed-mcp.js'
import { realPluginDirectory } from './preview-directory.js'

function refuse(message = 'Managed plugin authorization unavailable') {
  throw Object.assign(new Error(message), { code: 'bot/refused' })
}

function operationsFor(type, operations = []) {
  if (!Array.isArray(operations)) refuse()
  if (type === 'skill' && !operations.length) return ['skill.read']
  if (type !== 'mcp' || !operations.every(op => typeof op === 'string' &&
    /^(?:tools\/call:[\w.-]+|resources\/list|resources\/read:[A-Za-z][A-Za-z\d+.-]*:[^\s*]+)$/u.test(op))) refuse()
  return [...new Set(['connect', 'tools/list', ...operations])]
}

const matches = (grant, key, botId) => grant.component === key && grant.subject.kind === 'bot' && grant.subject.id === botId

export function createManagedGrants(rt, managedStore, kills) {
  const store = managedStore()
  const listeners = new Set()
  const pending = new Map()
  const granting = new Map()
  let records = []
  // Teams without managed installs need no extra disk wait during Agent startup.
  let initialized = !!rt.home && !existsSync(resolve(rt.home, 'managed-plugins'))
  let loading
  let epoch = 0
  let stopped = false

  function refresh() {
    if (!loading) loading = readRecords().finally(() => { loading = undefined })
    return loading
  }

  async function readRecords() {
    const before = epoch
    try {
      const [next] = await Promise.all([store.list(), kills.load()])
      if (before === epoch) {
        records = next
        initialized = true
        for (const [sourceId, denial] of pending) {
          if (!denial.retry) continue
          const record = next.find(item => item.sourceId === sourceId)
          if (record?.fingerprint === denial.revision &&
            record.grants.some(grant => denial.blocks(grant.component, grant.subject.id))) {
            if (record.generation !== denial.retry.expectedGeneration) clearTimeout(denial.timer)
            continue
          }
          clearTimeout(denial.timer)
          pending.delete(sourceId)
          void notify(sourceId).catch(() => {})
        }
      }
      return records
    } catch (error) {
      if (before === epoch) {
        records = []
        initialized = false
      }
      throw error
    }
  }

  function terminated({ sourceId, packageId, version, fingerprint }) {
    return [sourceId, packageId].some(id => kills.evaluate({ id, version, contentHash: fingerprint }))
  }

  function enabled(record, key, botId) {
    const live = records.find(r => r.sourceId === record.sourceId)
    const denial = pending.get(record.sourceId)
    return !stopped && rt.readOnly() === undefined && !!rt.botOf(botId) && !!live &&
      live.generation === record.generation && live.fingerprint === record.fingerprint && !terminated(live) &&
      !denial?.blocks(key, botId) && live.grants.some(g => matches(g, key, botId))
  }

  function dataDirectory(record, botId) {
    const name = createHash('sha256').update(JSON.stringify([record.sourceId, botId])).digest('hex')
    return resolve(rt.home, 'managed-plugins', 'data', name)
  }

  function notify(sourceId) {
    return Promise.all([...listeners].map(async fn => fn(sourceId)))
  }

  async function installed(next, prior) {
    epoch++
    records = next
    initialized = true
    if (!prior) return
    const denial = pending.get(prior.sourceId)
    if (denial?.retry) {
      clearTimeout(denial.timer)
      pending.delete(prior.sourceId)
    }
    await notify(prior.sourceId)
    const error = await denial?.cleanup
    if (error) throw error
  }

  function view() {
    return records.map(record => {
      const { sourceId, packageId, version, fingerprint, generation } = record
      const components = record.components.map(({ key, type, id, shortName, conflict }) => {
        const byBot = new Map()
        for (const grant of record.grants) {
          if (grant.component !== key || grant.subject.kind !== 'bot') continue
          const botId = grant.subject.id
          if (!byBot.has(botId)) byBot.set(botId, { botId, operations: [] })
          byBot.get(botId).operations.push(grant.operation)
        }
        const reason = terminated(record) ? 'terminated' : conflict ? 'conflict' : pending.has(sourceId) ? 'pending' : null
        return { key, type, id, shortName, conflict, grants: [...byBot.values()], ...(reason && { reason }) }
      })
      return { sourceId, packageId, version, fingerprint, generation, components }
    })
  }

  // Remove only empty directories owned by this subject. Persistent plugin data
  // and directories still used by sibling services survive revocation.
  async function releaseDirectory(record, botId) {
    if (record.grants.some(g => g.operation === 'connect' && g.subject.id === botId)) return
    const dir = dataDirectory(record, botId)
    try {
      const actual = await managedDataPath(dir)
      if (!relative(actual, await realpath(actual))) await rmdir(actual)
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
    }
  }

  async function managedDataPath(dir, create = false) {
    const root = resolve(rt.home, 'managed-plugins')
    const actual = await realPluginDirectory(root)
    const data = join(actual, 'data')
    if (create) await mkdir(data, { recursive: true, mode: 0o700 })
    if (relative(data, await realPluginDirectory(data))) refuse()
    return join(actual, relative(root, dir))
  }

  async function describe(record, item, botId, binding, lease, preview) {
    if (item.conflict || terminated(record) || !rt.botOf(botId)) refuse()
    if (binding !== undefined && (binding?.kind !== 'secret' || item.type !== 'mcp')) refuse()
    let result
    if (item.type === 'mcp') {
      rt.assertTeamWriteLease(lease, 'managed plugin data')
      const original = dataDirectory(record, botId)
      const dir = await managedDataPath(original, true)
      const created = await mkdir(dir, { recursive: true, mode: 0o700 })
      try {
        if (relative(dir, await realPluginDirectory(dir))) refuse()
        result = await describeManagedMcp(store, item.key, dir, binding)
      } finally {
        if (created && (preview || !result)) await releaseDirectory(record, botId)
      }
    } else {
      result = await store.resolveComponent(item.key)
      if (!result || item.type !== 'skill') refuse()
      result = { ...result, target: item.key, purpose: 'skill.read' }
    }
    if (result.generation !== record.generation || result.revision !== record.fingerprint || terminated(record)) refuse()
    return { target: result.target, purpose: result.purpose }
  }

  async function commit(input, lease, denial) {
    const { sourceId } = input
    let next
    try {
      next = await managedStore(lease).setGrants(input)
    } catch (error) {
      if (!denial) throw error
      // Keep blocking while waiting for a new lease. Only one caller can claim
      // the failed write, and it must still match the original disk generation.
      denial.retry = input
      if (error.code === 'ESTALE') await refresh().catch(() => {})
      else if (!stopped && pending.get(sourceId) === denial && error.code !== 'ELOCKLOST') {
        denial.timer = setTimeout(() => {
          if (stopped || pending.get(sourceId) !== denial || denial.retry !== input) return
          denial.retry = undefined
          void commit(input, lease, denial).catch(() => {})
        }, 1000)
        denial.timer.unref?.()
      }
      refuse('Managed plugin denial is active but has not been saved')
    }
    epoch++
    const index = records.findIndex(r => r.sourceId === sourceId)
    records = [...records]
    records[index < 0 ? records.length : index] = next
    if (denial) {
      const cleanupError = await denial.cleanup
      try {
        if (!cleanupError) {
          for (const id of denial.directories) await releaseDirectory(next, id)
        }
      } finally {
        pending.delete(sourceId)
        await notify(sourceId)
      }
      if (cleanupError) throw cleanupError
    } else {
      granting.get(sourceId).resolve(next)
      granting.delete(sourceId)
      if (!pending.has(sourceId)) await notify(sourceId)
    }
    return { managed: view() }
  }

  async function endpoint(action, body) {
    const { sourceId, expectedGeneration, component, botId, binding, operations, target } = structuredClone(body)
    const disable = action === 'disable-managed'
    const revoke = action === 'revoke-managed'
    if (!disable && (typeof botId !== 'string' || !botId.trim())) refuse()
    if (!records.some(r => r.sourceId === sourceId)) {
      await rt.load()
      await refresh()
    }
    const record = records.find(r => r.sourceId === sourceId)
    const failed = pending.get(sourceId)
    const retryable = failed?.retry &&
      failed.revision === record?.fingerprint && (disable || (revoke && !failed.disable && failed.blocks(component, botId)))
    if (stopped || !record || record.generation !== expectedGeneration || (failed && !retryable)) {
      refuse('Stale or pending managed plugin change')
    }
    const item = record.components.find(c => c.key === component)
    if (!disable && !item) refuse()
    const lease = rt.teamWriteLease()
    rt.assertTeamWriteLease(lease, 'managed plugin authorization')
    const generation = nextPluginGeneration(record.generation)
    const retained = current => disable ? [] : current.grants.filter(g => !matches(g, component, botId))
      .map(g => ({ ...g, generation: nextPluginGeneration(current.generation) }))
    if (disable || revoke) {
      if (failed) {
        clearTimeout(failed.timer)
        const input = failed.retry
        failed.retry = undefined
        if (failed.disable === disable && input.expectedGeneration === expectedGeneration) return commit(input, lease, failed)
      }
      // A package disable may widen a failed single-Bot denial, never narrow it.
      const denial = { disable, revision: record.fingerprint, blocks: (key, id) => disable || (key === component && id === botId) }
      pending.set(sourceId, denial)
      const cleanup = notify(sourceId).then(() => null, error => error)
      denial.cleanup = failed ? Promise.all([failed.cleanup, cleanup]).then(([prior, next]) => prior ?? next) : cleanup
      const writing = granting.get(sourceId)
      const current = writing ? await writing.promise : record
      denial.directories = new Set(current.grants.filter(g => g.operation === 'connect' &&
        denial.blocks(g.component, g.subject.id)).map(g => g.subject.id))
      return commit({ sourceId, expectedGeneration: current.generation, grants: retained(current) }, lease, denial)
    }
    const allowed = operationsFor(item.type, operations)
    const summary = await describe(record, item, botId, binding, lease, action === 'describe-managed')
    if (action === 'describe-managed') return summary
    if (target !== summary.target || pending.has(sourceId) || !rt.botOf(botId)) refuse()
    const grants = retained(record)
    for (const operation of allowed) {
      const request = { component, revision: record.fingerprint, generation, subject: { kind: 'bot', id: botId }, operation, ...summary }
      const current = { ...request, enabled: true, terminated: terminated(record) }
      const session = { intent: 'grant', channel: 'local', privacy: 'allowed', group: 'inherit', memberAllowed: true,
        recipient: botId, hardAllowed: true, readOnly: rt.readOnly() !== undefined }
      if (decidePluginAuthorization({ request, current, grant: null, session }).decision !== 'manual') refuse()
      grants.push(request)
    }
    if (granting.has(sourceId) || !records.some(r => r.sourceId === sourceId && r.generation === expectedGeneration)) refuse()
    const writing = Promise.withResolvers()
    granting.set(sourceId, writing)
    try {
      return await commit({ sourceId, expectedGeneration, grants }, lease)
    } finally {
      if (granting.get(sourceId) === writing) {
        granting.delete(sourceId)
        writing.resolve(record)
      }
    }
  }

  function dispose() {
    stopped = true
    for (const denial of pending.values()) clearTimeout(denial.timer)
    listeners.clear()
  }

  const managed = { store, records: () => records, refresh, terminated, enabled, dataDirectory,
    ready: () => initialized ? undefined : refresh().catch(() => {}),
    pending: sourceId => pending.has(sourceId),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) } }
  return { managed, endpoint, installed, view, notify, dispose }
}
