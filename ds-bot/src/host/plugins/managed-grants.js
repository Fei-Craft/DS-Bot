import { dataName } from './managed-storage.js'
import { existsSync } from 'node:fs'
import { mkdir, rmdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { decidePluginAuthorization, nextPluginGeneration } from '../feature-plugin-authorization.js'
import { reviewManagedChange } from './managed-review.js'
import { describeManagedMcp } from './managed-mcp.js'
import { canonicalParentPath, isManagedPath } from './managed-path.js'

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
  const reviews = new Map()
  const changing = new Set()
  let records = []
  // Teams without managed installs need no extra disk wait during Agent startup.
  let initialized = !!rt.home && !existsSync(resolve(rt.home, 'managed-plugins'))
  // Read-only snapshots do not run crash/kill-list recovery; track that separately.
  let resumed = false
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
      await kills.load()
      const writable = rt.readOnly() === undefined
      const runResume = writable && !resumed && store.resume
      const next = runResume
        ? await managedStore(rt.teamWriteLease()).resume(terminated) : await store.list()
      if (before === epoch) {
        records = next.map(item => changing.has(item.sourceId)
          ? records.find(r => r.sourceId === item.sourceId) ?? item : item)
        initialized = true
        if (writable && (runResume || !store.resume)) resumed = true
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
    return !stopped && !changing.has(record.sourceId) && !!live && !live.pendingCleanup && !live.transition && !live.removed &&
      rt.readOnly() === undefined && !!rt.botOf(botId) &&
      live.generation === record.generation && live.fingerprint === record.fingerprint && !terminated(live) &&
      !denial?.blocks(key, botId) && live.grants.some(g => matches(g, key, botId))
  }

  function dataDirectory(record, botId) {
    const name = dataName(record, botId)
    return resolve(rt.home, 'managed-plugins', 'data', name)
  }

  async function checkedDataDirectory(record, botId, create = false) {
    const root = await canonicalParentPath(resolve(rt.home, 'managed-plugins'))
    if (!await isManagedPath(root, true)) refuse()
    const parent = join(root, 'data')
    const dir = join(parent, dataName(record, botId))
    let created = false
    for (const path of [parent, dir]) {
      if (create) {
        try {
          await mkdir(path, { mode: 0o700 })
          if (path === dir) created = true
        } catch (error) {
          if (error.code !== 'EEXIST') throw error
        }
      }
      if (!await isManagedPath(path, true)) refuse()
    }
    return { dir, created }
  }

  async function notify(sourceId) {
    const results = await Promise.allSettled([...listeners].map(async fn => fn(sourceId)))
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason ?? new Error('Managed cleanup failed')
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
        const reason = changing.has(sourceId) || record.pendingCleanup ? 'pending' : terminated(record) ? 'terminated' : conflict ? 'conflict' : pending.has(sourceId) ? 'pending' : null
        return { key, type, id, shortName, conflict, grants: [...byBot.values()], ...(reason && { reason }) }
      })
      return { sourceId, packageId, version, fingerprint, generation, components,
        removed: !!record.removed, pendingCleanup: !!(record.pendingCleanup || record.transition),
        tombstones: record.tombstones ?? [], dataBots: record.dataBots ?? [] }
    })
  }

  // Remove only empty directories owned by this subject. Persistent plugin data
  // and directories still used by sibling services survive revocation.
  async function releaseDirectory(record, botId) {
    if (record.grants.some(g => g.operation === 'connect' && g.subject.id === botId)) return
    try {
      const { dir } = await checkedDataDirectory(record, botId)
      await rmdir(dir)
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
    }
  }

  async function describe(record, item, botId, binding, lease, preview) {
    if (item.conflict || terminated(record) || !rt.botOf(botId)) refuse()
    if (binding !== undefined && (binding?.kind !== 'secret' || item.type !== 'mcp')) refuse()
    let result
    if (item.type === 'mcp') {
      rt.assertTeamWriteLease(lease, 'managed plugin data')
      const { dir, created } = await checkedDataDirectory(record, botId, true)
      try {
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
      const transient = ['EAGAIN', 'EBUSY', 'EINTR', 'EIO', 'EMFILE', 'ENFILE', 'ENOSPC', 'ETIMEDOUT'].includes(error.code)
      if (!stopped && pending.get(sourceId) === denial && transient) {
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

  async function change(action, body, record, lease, signal, failed) {
    const { sourceId, generation, sourcePath } = record
    if (granting.has(sourceId)) refuse()
    if (action === 'preview-change-managed') {
      if (record.pendingCleanup || record.transition) refuse()
      const result = await reviewManagedChange(rt, record, body.change, terminated, signal)
      if (stopped || granting.has(sourceId) || pending.get(sourceId) !== failed || (failed && !failed.retry)) refuse()
      reviews.set(sourceId, { action: body.change, generation, token: result.token, fingerprint: result.after?.fingerprint })
      return result
    }
    const review = reviews.get(sourceId)
    if (action === 'retry-cleanup-managed' ? !(record.pendingCleanup || record.transition) :
      !review || review.action !== action || review.generation !== generation || review.token !== body.token) refuse()
    reviews.delete(sourceId)
    if (failed) clearTimeout(failed.timer)
    // Reuse the grant writer barrier so a concurrent denial takes the final disk generation.
    const writing = Promise.withResolvers()
    granting.set(sourceId, writing)
    changing.add(sourceId)
    const cleanup = notify(sourceId).then(() => null, error => error)
    let next
    try {
      next = await managedStore(lease).change({ action, sourceId, path: sourcePath, expectedGeneration: generation,
        fingerprint: review?.fingerprint, purgeData: action === 'uninstall-managed' && body.purgeData === true,
        terminated, denied: grant => {
          const denial = pending.get(sourceId)
          return stopped || !!denial?.blocks(grant?.component, grant?.subject.id)
        },
        async stop() {
          const error = (await failed?.cleanup) ?? await cleanup
          if (error) throw error
        } }, signal)
    } catch (error) {
      if (error.code === 'ELOCKLOST' || signal?.aborted) throw error
      refuse('Managed plugin change failed. Review the current installation before retrying.')
    } finally {
      await cleanup
      if (!next) next = await store.list().then(rows => rows.find(r => r.sourceId === sourceId), () => undefined)
      epoch++
      records = records.map(r => r.sourceId === sourceId ? next ?? { ...r, grants: [], pendingCleanup: true } : r)
      if (failed && (next?.removed || next?.pendingCleanup || next?.transition)) pending.delete(sourceId)
      changing.delete(sourceId)
      granting.delete(sourceId)
      writing.resolve(next ?? record)
      if (!pending.has(sourceId)) await notify(sourceId)
    }
    return { managed: view() }
  }

  async function endpoint(action, body, signal) {
    body = structuredClone(body)
    const { sourceId, expectedGeneration, component, botId, binding, operations, target } = body
    const lifecycle = ['preview-change-managed', 'update-managed', 'restore-managed', 'uninstall-managed',
      'retry-cleanup-managed'].includes(action)
    const disable = action === 'disable-managed'
    const revoke = action === 'revoke-managed'
    if (!lifecycle && !disable && (typeof botId !== 'string' || !botId.trim())) refuse()
    if (!records.some(r => r.sourceId === sourceId)) {
      await rt.load()
      await refresh()
    }
    const record = records.find(r => r.sourceId === sourceId)
    const failed = pending.get(sourceId)
    const retryable = failed?.retry && failed.retry.expectedGeneration === expectedGeneration &&
      failed.revision === record?.fingerprint && (disable || (revoke && !failed.disable && failed.blocks(component, botId)))
    const uninstall = action === 'uninstall-managed' || (action === 'preview-change-managed' && body.change === 'uninstall-managed')
    const recovering = uninstall && failed?.retry && !changing.has(sourceId)
    if (stopped || !record || record.generation !== expectedGeneration || (failed && !recovering && (!retryable || changing.has(sourceId)))) {
      refuse('Stale or pending managed plugin change')
    }
    const item = record.components.find(c => c.key === component)
    if (!lifecycle && !disable && item?.type !== 'skill' && item?.type !== 'mcp') refuse()
    const lease = rt.teamWriteLease()
    rt.assertTeamWriteLease(lease, 'managed plugin authorization')
    if (lifecycle) return change(action, body, record, lease, signal, failed)
    if (!disable && !revoke && (changing.has(sourceId) || record.pendingCleanup || record.transition || record.removed)) refuse()
    const generation = nextPluginGeneration(record.generation)
    const retained = current => disable ? [] : current.grants.filter(g => !matches(g, component, botId))
      .map(g => ({ ...g, generation: nextPluginGeneration(current.generation) }))
    if (disable || revoke) {
      if (failed) {
        clearTimeout(failed.timer)
        const input = failed.retry
        failed.retry = undefined
        if (failed.disable === disable) return commit(input, lease, failed)
      }
      // A package disable may widen a failed single-Bot denial, never narrow it.
      const denial = { disable, revision: record.fingerprint, blocks: (key, id) => disable || (key === component && id === botId) }
      pending.set(sourceId, denial)
      const cleanup = notify(sourceId).then(() => null, error => error)
      denial.cleanup = failed ? Promise.all([failed.cleanup, cleanup]).then(([prior, next]) => prior ?? next) : cleanup
      const writing = granting.get(sourceId)
      const current = writing ? await writing.promise : record
      if (current.removed || current.pendingCleanup || current.transition ||
        (writing && current.generation !== record.generation && !current.grants.some(g => denial.blocks(g.component, g.subject.id)))) {
        const error = await denial.cleanup
        pending.delete(sourceId)
        await notify(sourceId)
        if (error) throw error
        return { managed: view() }
      }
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
    resolveDataDirectory: async (record, botId) => (await checkedDataDirectory(record, botId)).dir,
    ready: () => {
      // Read-only windows keep reading the primary's disk state; after lock takeover
      // resume() must run once for crash cleanup and kill-list revocation.
      const needsRefresh = !initialized || rt.readOnly() !== undefined || !resumed
      return needsRefresh ? refresh().catch(() => {}) : undefined
    },
    pending: sourceId => pending.has(sourceId) || changing.has(sourceId),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) } }
  return { managed, endpoint, view, notify, dispose }
}
