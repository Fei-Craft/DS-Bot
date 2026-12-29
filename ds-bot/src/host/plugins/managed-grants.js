import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, realpath, rmdir } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { decidePluginAuthorization, nextPluginGeneration } from '../feature-plugin-authorization.js'
import { isManagedMcpOperation } from '../../shared/managed-operation.js'
import { describeManagedMcp } from './managed-mcp.js'
import { realPluginDirectory } from './preview-directory.js'

function refuse(message = 'Managed plugin authorization unavailable') {
  throw Object.assign(new Error(message), { code: 'bot/refused' })
}

function operationsFor(type, operations = []) {
  if (!Array.isArray(operations)) refuse()
  if (type === 'skill' && !operations.length) return ['skill.read']
  if (type !== 'mcp' || !operations.every(isManagedMcpOperation)) refuse()
  return [...new Set(['connect', 'tools/list', ...operations])]
}

const matches = (grant, key, botId) => grant.component === key && grant.subject.kind === 'bot' && grant.subject.id === botId
const targetKey = (key, botId) => JSON.stringify([key, botId])

export function createManagedGrants(rt, managedStore, kills, runtimeOccupied) {
  const store = managedStore()
  const listeners = new Set()
  const pending = new Map()
  const granting = new Map()
  const dataDirHolders = new Map()
  const dirHoldKey = (sourceId, botId) => JSON.stringify([sourceId, botId])
  const holdDataDir = (sourceId, botId) => {
    const key = dirHoldKey(sourceId, botId)
    dataDirHolders.set(key, (dataDirHolders.get(key) ?? 0) + 1)
  }
  async function releaseHeldDataDir(record, botId, remove) {
    const key = dirHoldKey(record.sourceId, botId)
    const remaining = (dataDirHolders.get(key) ?? 1) - 1
    if (remaining > 0) dataDirHolders.set(key, remaining)
    else dataDirHolders.delete(key)
    if (!remove || remaining > 0) return
    const inflight = granting.get(record.sourceId)
    if (inflight) await inflight.promise.catch(() => {})
    if ((dataDirHolders.get(key) ?? 0) > 0 || granting.has(record.sourceId)) return
    const live = records.find(r => r.sourceId === record.sourceId) ?? record
    await releaseDirectory(live, botId).catch(() => {})
  }
  let records = []
  // Teams without managed installs need no extra disk wait during Agent startup.
  let initialized = !!rt.home && !existsSync(resolve(rt.home, 'managed-plugins'))
  let loading
  let loadingEpoch = -1
  let epoch = 0
  let stopped = false

  function refresh() {
    if (loading && loadingEpoch === epoch) return loading
    const prior = loading
    const targetEpoch = epoch
    const run = (prior ? prior.catch(() => {}) : Promise.resolve())
      .then(() => readRecords())
      .finally(() => { if (loading === run) loading = undefined })
    loadingEpoch = targetEpoch
    loading = run
    return run
  }

  async function readRecords() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = epoch
      try {
        const [next] = await Promise.all([store.list(), kills.load()])
        if (before !== epoch) continue
        const firstLoad = !initialized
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
        if (firstLoad && next.length > 0) {
          for (const item of next) void notify(item.sourceId).catch(() => {})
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
    return records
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
    const live = next.find(item => item.sourceId === prior.sourceId)
    const superseded = denial && (!live || live.fingerprint !== denial.revision ||
      !live.grants.some(grant => denial.blocks(grant.component, grant.subject.id)))
    if (denial && (denial.retry || superseded)) {
      clearTimeout(denial.timer)
      pending.delete(prior.sourceId)
    }
    await notify(prior.sourceId)
    const error = await denial?.cleanup
    if (error) throw error
  }

  function view() {
    const occupied = new Map()
    for (const entry of runtimeOccupied?.() ?? []) {
      if (entry?.id) occupied.set(entry.id.toLowerCase(), entry.owner)
    }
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
        const effectiveConflict = conflict ?? (shortName ? occupied.get(shortName.toLowerCase()) : undefined) ?? null
        const reason = terminated(record) ? 'terminated' : effectiveConflict ? 'conflict' : pending.has(sourceId) ? 'pending' : null
        return { key, type, id, shortName, conflict: effectiveConflict, grants: [...byBot.values()], ...(reason && { reason }) }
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
    const bot = rt.botOf(botId)
    if (item.conflict || terminated(record) || !bot) refuse()
    if (item.type === 'mcp' && bot.private === true) refuse()
    if (binding !== undefined && (binding?.kind !== 'secret' || item.type !== 'mcp')) refuse()
    let result
    let created = false
    let holding = false
    if (item.type === 'mcp') {
      rt.assertTeamWriteLease(lease, 'managed plugin data')
      holdDataDir(record.sourceId, botId)
      holding = true
      let transfer = false
      try {
        const original = dataDirectory(record, botId)
        const dir = await managedDataPath(original, true)
        created = Boolean(await mkdir(dir, { recursive: true, mode: 0o700 }))
        if (relative(dir, await realPluginDirectory(dir))) refuse()
        result = await describeManagedMcp(store, item.key, dir, binding)
        if (result.generation !== record.generation || result.revision !== record.fingerprint || terminated(record)) refuse()
        if (!preview) transfer = true
      } finally {
        if (!transfer) await releaseHeldDataDir(record, botId, created)
      }
      return { target: result.target, purpose: result.purpose, created: created && !preview, holdingDataDir: !preview }
    }
    result = await store.resolveComponent(item.key)
    if (!result || item.type !== 'skill') refuse()
    result = { ...result, target: item.key, purpose: 'skill.read' }
    if (result.generation !== record.generation || result.revision !== record.fingerprint || terminated(record)) refuse()
    return { target: result.target, purpose: result.purpose, created: false, holdingDataDir: holding }
  }

  async function commit(input, lease, denial) {
    const { sourceId } = input
    const write = denial ? Promise.withResolvers() : null
    if (denial) {
      const priorFinish = denial.finishWrite
      denial.settled = write.promise
      denial.finishWrite = () => {
        priorFinish?.()
        write.resolve()
      }
    }
    let next
    try {
      next = await managedStore(lease).setGrants(input)
    } catch (error) {
      denial?.finishWrite?.()
      if (!denial) throw error
      if (pending.get(sourceId) !== denial) refuse('Managed plugin denial is active but has not been saved')
      // Keep blocking while waiting for a new lease. Only one caller can claim
      // the failed write, and it must still match the original disk generation.
      denial.retry = input
      const scheduleRetry = () => {
        if (stopped || pending.get(sourceId) !== denial || denial.retry !== input) return
        denial.timer = setTimeout(() => {
          if (stopped || pending.get(sourceId) !== denial || denial.retry !== input) return
          denial.retry = undefined
          const nextLease = rt.teamWriteLease?.()
          void commit(input, nextLease, denial).catch(() => {})
        }, 1000)
        denial.timer.unref?.()
      }
      if (error.code === 'ESTALE') {
        const refreshed = await refresh().then(() => true, () => false)
        if (!refreshed && pending.get(sourceId) === denial) scheduleRetry()
      } else if (error.code === 'ELOCKLOST') {
        const live = records.find(item => item.sourceId === sourceId)
        if (!live || live.fingerprint !== denial.revision || !live.grants.some(g => denial.blocks(g.component, g.subject.id))) {
          clearTimeout(denial.timer)
          pending.delete(sourceId)
          void notify(sourceId).catch(() => {})
        }
      } else {
        scheduleRetry()
      }
      refuse('Managed plugin denial is active but has not been saved')
    }
    epoch++
    const index = records.findIndex(r => r.sourceId === sourceId)
    records = [...records]
    records[index < 0 ? records.length : index] = next
    denial?.finishWrite?.()
    if (denial) {
      // A wider revocation superseded this write; let the newer denial finish cleanup and release.
      if (pending.get(sourceId) !== denial) return { managed: view() }
      const cleanupError = await denial.cleanup
      try {
        if (!cleanupError && pending.get(sourceId) === denial) {
          for (const id of denial.directories) await releaseDirectory(next, id)
        }
      } finally {
        if (pending.get(sourceId) === denial) pending.delete(sourceId)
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
    const existing = pending.get(sourceId)
    const sameRevision = existing?.revision === record?.fingerprint
    const widening = !!existing && sameRevision && (
      (disable && !existing.disable) ||
      (revoke && !existing.disable && !existing.blocks(component, botId))
    )
    const retryable = !!existing?.retry && sameRevision &&
      (disable || (revoke && !existing.disable && existing.blocks(component, botId)))
    if (stopped || !record || record.generation !== expectedGeneration || (existing && !retryable && !widening)) {
      refuse('Stale or pending managed plugin change')
    }
    const item = record.components.find(c => c.key === component)
    if (!disable && !item) refuse()
    const lease = rt.teamWriteLease()
    rt.assertTeamWriteLease(lease, 'managed plugin authorization')
    const generation = nextPluginGeneration(record.generation)
    const retained = (current, blocks) => current.grants.filter(g => !blocks(g.component, g.subject.id))
      .map(g => ({ ...g, generation: nextPluginGeneration(current.generation) }))
    if (disable || revoke) {
      if (existing && !widening) {
        clearTimeout(existing.timer)
        const input = existing.retry
        existing.retry = undefined
        if (existing.disable === disable && input.expectedGeneration === expectedGeneration) return commit(input, lease, existing)
      }
      if (existing) {
        clearTimeout(existing.timer)
        existing.retry = undefined
      }
      // A package disable or sibling revoke may monotonically widen a pending denial, never narrow it.
      const targets = new Set(existing?.targets ?? [])
      if (!disable) targets.add(targetKey(component, botId))
      const denialDisable = disable || existing?.disable === true
      const blocks = (key, id) => denialDisable || targets.has(targetKey(key, id))
      const initialWrite = Promise.withResolvers()
      const denial = { disable: denialDisable, targets, revision: record.fingerprint, blocks,
        directories: new Set(existing?.directories ?? []),
        settled: initialWrite.promise, finishWrite: () => initialWrite.resolve() }
      pending.set(sourceId, denial)
      const cleanup = notify(sourceId).then(() => null, error => error)
      denial.cleanup = existing ? Promise.all([existing.cleanup, cleanup]).then(([prior, next]) => prior ?? next) : cleanup
      if (existing?.settled) await existing.settled
      const writing = granting.get(sourceId)
      const latest = writing ? await writing.promise : (records.find(r => r.sourceId === sourceId) ?? record)
      if (!latest || latest.fingerprint !== denial.revision) {
        // This denial cannot commit against its revision. If nothing newer superseded
        // it, leaving it in `pending` without `retry` would permanently lock the package.
        if (pending.get(sourceId) === denial) {
          pending.delete(sourceId)
          await notify(sourceId).catch(() => {})
        }
        denial.finishWrite()
        refuse('Stale or pending managed plugin change')
      }
      for (const g of latest.grants) {
        if (g.operation === 'connect' && denial.blocks(g.component, g.subject.id)) denial.directories.add(g.subject.id)
      }
      if (pending.get(sourceId) !== denial) {
        denial.finishWrite()
        return { managed: view() }
      }
      return commit({ sourceId, expectedGeneration: latest.generation, grants: retained(latest, denial.blocks) }, lease, denial)
    }
    const allowed = operationsFor(item.type, operations)
    const { target: describedTarget, purpose, created, holdingDataDir } = await describe(record, item, botId, binding, lease, action === 'describe-managed')
    const summary = { target: describedTarget, purpose }
    if (action === 'describe-managed') return summary
    let committed = false
    try {
      const bot = rt.botOf(botId)
      if (target !== summary.target || pending.has(sourceId) || !bot) refuse()
      const grants = retained(record, (key, id) => key === component && id === botId)
      for (const operation of allowed) {
        const request = { component, revision: record.fingerprint, generation, subject: { kind: 'bot', id: botId }, operation, ...summary }
        const current = { ...request, enabled: true, terminated: terminated(record) }
        const session = {
          intent: 'grant', channel: 'local',
          privacy: bot.private === true && item.type === 'mcp' ? 'blocked' : 'allowed',
          group: 'inherit', memberAllowed: true,
          recipient: botId, hardAllowed: true, readOnly: rt.readOnly() !== undefined,
        }
        if (decidePluginAuthorization({ request, current, grant: null, session }).decision !== 'manual') refuse()
        grants.push(request)
      }
      if (granting.has(sourceId) || !records.some(r => r.sourceId === sourceId && r.generation === expectedGeneration)) refuse()
      const writing = Promise.withResolvers()
      granting.set(sourceId, writing)
      try {
        const result = await commit({ sourceId, expectedGeneration, grants }, lease)
        committed = true
        return result
      } finally {
        if (granting.get(sourceId) === writing) {
          granting.delete(sourceId)
          writing.resolve(records.find(r => r.sourceId === sourceId) ?? record)
        }
      }
    } finally {
      if (holdingDataDir) await releaseHeldDataDir(record, botId, created && !committed)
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
