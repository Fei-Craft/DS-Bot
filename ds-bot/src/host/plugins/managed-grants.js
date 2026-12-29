import { dataName } from './managed-storage.js'
import { existsSync } from 'node:fs'
import { mkdir, realpath, rmdir } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { decidePluginAuthorization, nextPluginGeneration } from '../feature-plugin-authorization.js'
import { reviewManagedChange } from './managed-review.js'
import { describeManagedMcp } from './managed-mcp.js'
import { canonicalParentPath, isManagedPath } from './managed-path.js'
import { isManagedMcpOperation } from '../../shared/managed-mcp-operations.js'

function refuse(message = 'Managed plugin authorization unavailable') {
  throw Object.assign(new Error(message), { code: 'bot/refused' })
}

function operationsFor({ type, shortName }, operations = []) {
  if (!Array.isArray(operations)) refuse()
  if (type === 'skill' && !operations.length) return ['skill.read']
  if (type !== 'mcp' || !operations.every(op => isManagedMcpOperation(shortName, op))) refuse()
  return [...new Set(['connect', 'tools/list', ...operations])]
}

const matches = (grant, key, botId) => grant.component === key && grant.subject.kind === 'bot' && grant.subject.id === botId
const transientWriteErrors = new Set(['EAGAIN', 'EBUSY', 'EINTR', 'ENOSPC', 'EMFILE', 'ENFILE', 'ETIMEDOUT'])
const canRecover = (action, change, denial) => !!denial?.retry && (action === 'uninstall-managed' ||
  action === 'retry-cleanup-managed' || (action === 'preview-change-managed' && change === 'uninstall-managed'))

export function createManagedGrants(rt, managedStore, kills, occupied = () => []) {
  const store = managedStore()
  const listeners = new Set()
  const pending = new Map()
  const granting = new Map()
  const dataDirHolders = new Map()
  const dirHoldKey = (sourceId, botId) => JSON.stringify([sourceId, botId])
  const holdDataDir = (sourceId, botId) => {
    const key = dirHoldKey(sourceId, botId)
    const entry = dataDirHolders.get(key) ?? { count: 0, created: false, keep: false }
    entry.count += 1
    dataDirHolders.set(key, entry)
    return entry
  }
  async function releaseHeldDataDir(record, botId, keep) {
    const key = dirHoldKey(record.sourceId, botId)
    const entry = dataDirHolders.get(key) ?? { count: 1, created: false, keep: false }
    entry.count -= 1
    entry.keep ||= keep
    if (entry.count > 0) { dataDirHolders.set(key, entry); return }
    dataDirHolders.delete(key)
    if (!entry.created || entry.keep) return
    const inflight = granting.get(record.sourceId)
    if (inflight) await inflight.promise.catch(() => {})
    if ((dataDirHolders.get(key)?.count ?? 0) > 0 || granting.has(record.sourceId)) return
    const live = records.find(r => r.sourceId === record.sourceId) ?? record
    await releaseDirectory(live, botId).catch(() => {})
  }
  const reviews = new Map()
  const changing = new Set()
  const unverified = new WeakSet()
  let records = []
  // Teams without managed installs need no extra disk wait during Agent startup.
  let hasRead = !!rt.home && !existsSync(resolve(rt.home, 'managed-plugins'))
  // rt.readOnly() is not finalized until rt.load(); writable recovery is proven only by resume()
  // under the current team write lease so losing and re-acquiring state.lock re-runs recovery.
  let resumedLease = null
  let resumeFailed = false
  let loading
  let loadingLeaseKey = null
  let epoch = 0
  let stopped = false

  function currentLeaseKey() {
    if (rt.readOnly() !== undefined) return null
    const lease = typeof rt.teamWriteLease === 'function' ? rt.teamWriteLease() : undefined
    if (lease && typeof lease === 'object' && (lease.epoch !== undefined || lease.serial !== undefined || lease.access !== undefined)) {
      return `${lease.epoch ?? ''}:${lease.serial ?? ''}:${lease.access ?? ''}`
    }
    return 'writable'
  }
  const needsLeaseResume = () => {
    const key = currentLeaseKey()
    return key !== null && !!store.resume && resumedLease !== key
  }

  function refresh() {
    if (!loading) {
      let postEffects
      let finished
      loadingLeaseKey = currentLeaseKey()
      const run = readRecords()
        .then(result => {
          postEffects = result.postEffects
          return result.records
        })
        .finally(() => {
          if (loading === finished) {
            loading = undefined
            loadingLeaseKey = null
          }
        })
      finished = run.then(async loaded => {
        // Run subscriber notifications and denial reconciliation strictly AFTER
        // `loading` has cleared so listeners calling `managed.ready()` / `refresh()`
        // (e.g. read-only capability reconciliation) never deadlock awaiting themselves.
        if (postEffects) await postEffects()
        return loaded
      })
      loading = finished
      return finished
    }
    // If this host acquired a write lease while a read-only refresh was in flight, wait
    // for that pass to finish and then run a writable resume() pass before returning.
    if (needsLeaseResume() && loadingLeaseKey !== currentLeaseKey()) {
      return loading.then(
        loaded => (needsLeaseResume() ? refresh() : loaded),
        () => refresh(),
      )
    }
    return loading
  }

  async function readRecords() {
    const before = epoch
    let next
    let recover
    let leaseKeyAtStart = null
    try {
      await kills.load()
      leaseKeyAtStart = currentLeaseKey()
      recover = leaseKeyAtStart !== null && resumedLease !== leaseKeyAtStart && !!store.resume
      next = recover
        ? await managedStore(rt.teamWriteLease()).resume(terminated, message => rt.warn?.(message)) : await store.list()
    } catch (error) {
      if (recover) {
        rt.warn?.('ds-bot: managed plugin recovery failed; access remains disabled')
        resumedLease = null
        resumeFailed = true
        // Keep source identities visible in the library with access disabled, and retry
        // resume() on the next refresh/ready() instead of hiding installed packages.
        try {
          const fallback = await store.list()
          if (before === epoch) {
            records = fallback
            hasRead = true
          }
          return { records }
        } catch {
          throw error
        }
      }
      if (before === epoch) {
        records = []
        hasRead = false
        resumedLease = null
      }
      throw error
    }
    if (recover) {
      if (before === epoch) {
        resumedLease = currentLeaseKey() === leaseKeyAtStart ? leaseKeyAtStart : null
        resumeFailed = false
      } else {
        // A concurrent write bumped epoch while resume() ran on disk. Do not discard
        // disk revocations or mark resumed blindly: merge any non-active sources
        // whose disk state changed and notify their mounts.
        const currentDisk = await store.list().catch(() => next)
        const changedSources = []
        let allSynced = currentLeaseKey() === leaseKeyAtStart
        const merged = records.map(existing => {
          const disk = currentDisk.find(item => item.sourceId === existing.sourceId)
          if (!disk) return existing
          if (changing.has(disk.sourceId) || granting.has(disk.sourceId)) {
            allSynced = false
            return existing
          }
          if (disk.generation > existing.generation || disk.removed !== existing.removed ||
            !!disk.pendingCleanup !== !!existing.pendingCleanup || !!disk.transition !== !!existing.transition) {
            changedSources.push(disk.sourceId)
            return disk
          }
          return existing
        })
        for (const disk of currentDisk) {
          if (!merged.some(r => r.sourceId === disk.sourceId)) {
            merged.push(disk)
            changedSources.push(disk.sourceId)
          }
        }
        records = merged
        hasRead = true
        resumedLease = allSynced ? leaseKeyAtStart : null
        resumeFailed = false
        return {
          records,
          postEffects: async () => {
            for (const sourceId of changedSources) {
              await notify(sourceId).catch(error => rt.warn?.('ds-bot: managed post-resume notify failed: %s', error?.message ?? error))
            }
            await Promise.all([...pending.keys()].map(sourceId =>
              reconcileDenial(sourceId, records.find(record => record.sourceId === sourceId)).catch(() => {})))
          },
        }
      }
    }
    if (before === epoch) {
      if (currentLeaseKey() === null) resumedLease = null
      const prevBySource = new Map(records.map(r => [r.sourceId, r]))
      const updated = next.map(item => changing.has(item.sourceId)
        ? prevBySource.get(item.sourceId) ?? item : item)
      const changedSources = []
      const nextIds = new Set()
      for (const item of updated) {
        nextIds.add(item.sourceId)
        if (changing.has(item.sourceId)) continue
        const prev = prevBySource.get(item.sourceId)
        if (!prev || prev.generation !== item.generation || prev.fingerprint !== item.fingerprint ||
          prev.removed !== item.removed || !!prev.pendingCleanup !== !!item.pendingCleanup ||
          !!prev.transition !== !!item.transition || prev.grants.length !== item.grants.length) {
          changedSources.push(item.sourceId)
        }
      }
      for (const sourceId of prevBySource.keys()) {
        if (!nextIds.has(sourceId) && !changing.has(sourceId)) changedSources.push(sourceId)
      }
      records = updated
      hasRead = true
      return {
        records,
        postEffects: async () => {
          for (const sourceId of changedSources) {
            await notify(sourceId).catch(error => rt.warn?.('ds-bot: managed post-refresh notify failed: %s', error?.message ?? error))
          }
          await Promise.all([...pending.keys()].map(sourceId =>
            reconcileDenial(sourceId, next.find(record => record.sourceId === sourceId)).catch(() => {})))
        },
      }
    }
    return { records }
  }

  function terminated({ sourceId, packageId, version, fingerprint }) {
    return [sourceId, packageId].some(id => kills.evaluate({ id, version, contentHash: fingerprint }))
  }

  function enabled(record, key, botId) {
    const live = records.find(r => r.sourceId === record.sourceId)
    const denial = pending.get(record.sourceId)
    return !stopped && !resumeFailed && !needsLeaseResume() && !changing.has(record.sourceId) && !!live && !live.pendingCleanup && !live.transition && !live.removed &&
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
    const runtimeOwners = new Map()
    try {
      for (const entry of occupied() ?? []) {
        if (entry?.id) runtimeOwners.set(String(entry.id).toLowerCase(), entry.owner ?? 'occupied')
      }
    } catch { /* fallback to persisted conflict state */ }
    return records.map(record => {
      const { sourceId, sourcePath, packageId, version, fingerprint, generation } = record
      const components = record.components.map(({ key, type, id, shortName, conflict }) => {
        const byBot = new Map()
        for (const grant of record.grants) {
          if (grant.component !== key || grant.subject.kind !== 'bot') continue
          const botId = grant.subject.id
          if (!byBot.has(botId)) byBot.set(botId, { botId, operations: [] })
          byBot.get(botId).operations.push(grant.operation)
        }
        const liveConflict = conflict
          ?? (typeof shortName === 'string' ? runtimeOwners.get(shortName.toLowerCase()) : undefined)
          ?? null
        const effectiveConflict = liveConflict && liveConflict !== key ? liveConflict : null
        const reason = changing.has(sourceId) || record.pendingCleanup || record.transition ? 'pending' : terminated(record) ? 'terminated' : effectiveConflict ? 'conflict' : pending.has(sourceId) ? 'pending' : null
        return { key, type, id, shortName, conflict: effectiveConflict, grants: [...byBot.values()], ...(reason && { reason }) }
      })
      return { sourceId, sourcePath, packageId, version, fingerprint, generation, components,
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
    let created = false
    if (item.type === 'mcp') {
      rt.assertTeamWriteLease(lease, 'managed plugin data')
      const entry = holdDataDir(record.sourceId, botId)
      let transfer = false
      try {
        const checked = await checkedDataDirectory(record, botId, true)
        created = checked.created
        if (created) entry.created = true
        result = await describeManagedMcp(store, item.key, checked.dir, binding)
        if (result.generation !== record.generation || result.revision !== record.fingerprint || terminated(record)) refuse()
        if (!preview) transfer = true
      } finally {
        if (!transfer) await releaseHeldDataDir(record, botId, false)
      }
      return { target: result.target, purpose: result.purpose, created: created && !preview, holdingDataDir: !preview }
    }
    result = await store.resolveComponent(item.key)
    if (!result || item.type !== 'skill') refuse()
    result = { ...result, target: item.key, purpose: 'skill.read' }
    if (result.generation !== record.generation || result.revision !== record.fingerprint || terminated(record)) refuse()
    return { target: result.target, purpose: result.purpose, created: false, holdingDataDir: false }
  }

  function denialInput(record, denial) {
    for (const grant of record.grants) {
      if (grant.subject.kind === 'bot' && grant.operation === 'connect' && denial.blocksGrant(grant)) {
        denial.directories.add(grant.subject.id)
      }
    }
    return {
      sourceId: record.sourceId, expectedGeneration: record.generation,
      grants: record.grants.filter(g => !denial.blocksGrant(g))
        .map(g => ({ ...g, generation: nextPluginGeneration(record.generation) })),
    }
  }

  async function reconcileDenial(sourceId, record) {
    const denial = pending.get(sourceId)
    if (stopped || granting.has(sourceId) || !denial?.retry || record?.transition ||
      (record && record.generation < denial.retry.expectedGeneration)) return
    if (!record || record.removed || !record.grants.some(denial.blocksGrant)) {
      clearTimeout(denial.timer)
      pending.delete(sourceId)
      await notify(sourceId)
      return
    }
    if (record.generation === denial.retry.expectedGeneration && record.fingerprint === denial.revision) return
    clearTimeout(denial.timer)
    if (rt.readOnly() !== undefined) return
    const lease = rt.teamWriteLease()
    denial.revision = record.fingerprint
    denial.retry = denialInput(record, denial)
    await retryDenial(lease, denial)
  }

  function retryDenial(lease, denial) {
    const input = denial.retry
    denial.retry = undefined
    return commit(input, lease, denial)
  }

  async function commit(input, lease, denial) {
    const { sourceId } = input
    let next
    try {
      next = await managedStore(lease).setGrants(input)
    } catch (error) {
      if (!denial) throw error
      denial.retry = input
      if (!stopped && pending.get(sourceId) === denial && transientWriteErrors.has(error.code) && denial.retries < 2) {
        denial.retries++
        denial.timer = setTimeout(() => {
          if (stopped || granting.has(sourceId) || pending.get(sourceId) !== denial || denial.retry !== input) return
          void retryDenial(lease, denial).catch(() => {})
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
        await notify(sourceId).catch(error => rt.warn?.('ds-bot: managed notify after denial failed: %s', error?.message ?? error))
      }
      if (cleanupError) throw cleanupError
    } else {
      granting.get(sourceId).resolve(next)
      granting.delete(sourceId)
      // The grant is already committed and enabled; a failed mount cleanup must not
      // report the grant itself as failed.
      if (!pending.has(sourceId)) await notify(sourceId).catch(error => rt.warn?.('ds-bot: managed post-grant notify failed: %s', error?.message ?? error))
    }
    return { managed: view() }
  }

  async function change(action, body, record, lease, signal) {
    const { sourceId, generation, sourcePath } = record
    const blocked = () => granting.has(sourceId) ||
      (pending.has(sourceId) && !canRecover(action, body.change, pending.get(sourceId)))
    if (blocked()) refuse()
    if (action === 'preview-change-managed') {
      if (record.pendingCleanup || record.transition) refuse()
      const result = await reviewManagedChange(rt, record, body.change, terminated, signal)
      const live = records.find(r => r.sourceId === sourceId)
      if (stopped || blocked() || live?.generation !== generation || live.fingerprint !== record.fingerprint ||
        live.pendingCleanup || live.transition) refuse()
      reviews.set(sourceId, { action: body.change, generation, token: result.token, fingerprint: result.after?.fingerprint })
      return result
    }
    const review = reviews.get(sourceId)
    if (action === 'retry-cleanup-managed' ? !(record.pendingCleanup || record.transition) :
      !review || review.action !== action || review.generation !== generation || review.token !== body.token) refuse()
    reviews.delete(sourceId)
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
          return stopped || !!denial?.blocksGrant(grant)
        },
        async stop() {
          const error = await cleanup
          if (error) throw error
        } }, signal)
    } catch (error) {
      if (error.code === 'ELOCKLOST' || signal?.aborted) throw error
      refuse('Managed plugin change failed. Review the current installation before retrying.')
    } finally {
      await cleanup
      if (!next) next = await store.list().then(rows => rows.find(r => r.sourceId === sourceId), () => undefined)
      const current = next ?? { ...record, grants: [], pendingCleanup: true }
      if (!next) unverified.add(current)
      epoch++
      records = records.map(r => r.sourceId === sourceId ? current : r)
      changing.delete(sourceId)
      granting.delete(sourceId)
      writing.resolve(current)
      if (next && pending.get(sourceId)?.retry) await reconcileDenial(sourceId, next).catch(() => {})
      else if (!pending.has(sourceId)) await notify(sourceId).catch(error => rt.warn?.('ds-bot: managed post-change notify failed: %s', error?.message ?? error))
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
    } else if ((!disable && !revoke && (resumeFailed || needsLeaseResume())) || unverified.has(records.find(r => r.sourceId === sourceId))) {
      // Re-attempt startup recovery, run write-lease takeover recovery, or refresh stale
      // unverified state before judging grants, without delaying urgent revoke/disable denials.
      await refresh().catch(() => {})
    }
    if (resumeFailed && !disable && !revoke && action !== 'uninstall-managed' && action !== 'retry-cleanup-managed' &&
      !(action === 'preview-change-managed' && body.change === 'uninstall-managed')) {
      refuse('Managed plugin recovery failed')
    }
    const record = records.find(r => r.sourceId === sourceId)
    const failed = pending.get(sourceId)
    const retryable = !changing.has(sourceId) && !record?.pendingCleanup && !record?.transition &&
      failed?.retry && failed.retry.expectedGeneration === expectedGeneration &&
      failed.revision === record?.fingerprint && (disable || (revoke && !failed.disable && failed.blocks(component, botId)))
    if (stopped || !record || record.generation !== expectedGeneration ||
      (failed && !retryable && !canRecover(action, body.change, failed))) {
      refuse('Stale or pending managed plugin change')
    }
    const item = record.components.find(c => c.key === component)
    if (!lifecycle && !disable && !item) refuse()
    const lease = rt.teamWriteLease()
    rt.assertTeamWriteLease(lease, 'managed plugin authorization')
    if (lifecycle) return change(action, body, record, lease, signal)
    if (!disable && !revoke && (changing.has(sourceId) || record.pendingCleanup || record.transition || record.removed)) refuse()
    const generation = nextPluginGeneration(record.generation)
    if (disable || revoke) {
      if (failed) {
        clearTimeout(failed.timer)
        if (failed.disable === disable) return retryDenial(lease, failed)
      }
      // A package disable may widen a failed single-Bot denial, never narrow it.
      const denial = { disable, revision: record.fingerprint, retries: 0, directories: failed?.directories ?? new Set(),
        blocks: (key, id) => disable || (key === component && id === botId),
        blocksGrant: grant => disable || (!!grant && matches(grant, component, botId)) }
      pending.set(sourceId, denial)
      const cleanup = notify(sourceId).then(() => null, error => error)
      denial.cleanup = failed ? Promise.all([failed.cleanup, cleanup]).then(([prior, next]) => prior ?? next) : cleanup
      const writing = granting.get(sourceId)
      const current = writing ? await writing.promise : record
      if (current.pendingCleanup === true || current.transition) {
        // An unverified fallback record has empty grants only because list() failed:
        // keep the pre-wait grants so a single-Bot revoke does not wipe sibling Bots.
        denial.retry = denialInput(unverified.has(current) ? record : current, denial)
        refuse('Managed plugin denial is active but has not been saved')
      }
      if (current.removed || current.pendingCleanup ||
        (writing && current.generation !== record.generation && !current.grants.some(denial.blocksGrant))) {
        const error = await denial.cleanup
        try {
          if (!error && !current.removed) {
            const dirs = new Set(denial.directories)
            if (!disable && botId) dirs.add(botId)
            for (const id of dirs) await releaseDirectory(current, id)
          }
        } finally {
          pending.delete(sourceId)
          await notify(sourceId)
        }
        if (error) throw error
        return { managed: view() }
      }
      return commit(denialInput(current, denial), lease, denial)
    }
    const allowed = operationsFor(item, operations)
    const { target: describedTarget, purpose, holdingDataDir } = await describe(record, item, botId, binding, lease, action === 'describe-managed')
    const summary = { target: describedTarget, purpose }
    if (action === 'describe-managed') return summary
    let committed = false
    try {
      if (target !== summary.target || pending.has(sourceId) || !rt.botOf(botId)) refuse()
      const grants = record.grants.filter(g => !matches(g, component, botId)).map(g => ({ ...g, generation }))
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
        const result = await commit({ sourceId, expectedGeneration, grants }, lease)
        committed = true
        return result
      } finally {
        if (granting.get(sourceId) === writing) {
          granting.delete(sourceId)
          writing.resolve(record)
        }
      }
    } finally {
      if (holdingDataDir) await releaseHeldDataDir(record, botId, committed)
    }
  }

  async function install(input, lease, signal) {
    if (!hasRead || needsLeaseResume()) await refresh()
    if (resumeFailed) refuse('Managed plugin recovery failed')
    if (!input?.sourceId && typeof input?.path === 'string') {
      const resolvedPath = resolve(input.path)
      const requestedPath = await realpath(resolvedPath).catch(() => resolvedPath)
      if (records.some(r => r.sourcePath && !relative(r.sourcePath, requestedPath))) {
        refuse('Managed plugin source is already registered. Open Installed plugins to update or restore the package instead of installing it again.')
      }
    }
    const targetedSourceId = typeof input?.sourceId === 'string' && input.sourceId.trim() ? input.sourceId : undefined
    let heldSourceId
    let writing
    let draining
    let next
    let failure
    if (targetedSourceId) {
      if (granting.has(targetedSourceId) || pending.has(targetedSourceId) || changing.has(targetedSourceId)) {
        refuse('Stale or pending managed plugin change')
      }
      heldSourceId = targetedSourceId
      writing = Promise.withResolvers()
      granting.set(targetedSourceId, writing)
      changing.add(targetedSourceId)
    }
    try {
      next = await managedStore(lease).install({ ...input, async stop(sourceId) {
        if (heldSourceId !== sourceId) {
          if (granting.has(sourceId) || pending.has(sourceId) || changing.has(sourceId)) {
            refuse('Stale or pending managed plugin change')
          }
          heldSourceId = sourceId
          writing = Promise.withResolvers()
          granting.set(sourceId, writing)
          changing.add(sourceId)
        }
        draining = notify(sourceId).then(() => null, error => error)
        const error = await draining
        if (error) throw error
      } }, signal)
    } catch (error) {
      failure = error
    } finally {
      const sourceId = heldSourceId ?? targetedSourceId
      if (!next && sourceId) {
        next = await store.list().then(rows => rows.find(r => r.sourceId === sourceId), () => undefined)
        if (!next && failure?.published) {
          const existing = records.find(r => r.sourceId === sourceId)
          if (existing) {
            const fallback = { ...existing, grants: [], pendingCleanup: true }
            unverified.add(fallback)
            next = fallback
          }
          hasRead = false
        }
      } else if (!next && failure?.published) {
        const refreshed = await store.list().catch(() => undefined)
        if (refreshed) {
          epoch++
          records = refreshed
          hasRead = true
        } else {
          hasRead = false
        }
      }
      if (next) {
        epoch++
        const index = records.findIndex(r => r.sourceId === next.sourceId)
        records = [...records]
        records[index < 0 ? records.length : index] = next
        if (!unverified.has(next)) hasRead = true
      }
      if (sourceId) {
        changing.delete(sourceId)
        if (granting.get(sourceId) === writing) granting.delete(sourceId)
        writing?.resolve(next ?? records.find(r => r.sourceId === sourceId))
        const current = records.find(r => r.sourceId === sourceId)
        if (current && pending.get(sourceId)?.retry) await reconcileDenial(sourceId, current).catch(() => {})
        else if (!pending.has(sourceId)) await notify(sourceId).catch(() => {})
      }
    }
    if (failure) throw failure
    return { managed: view() }
  }

  function dispose() {
    stopped = true
    for (const denial of pending.values()) clearTimeout(denial.timer)
    listeners.clear()
  }

  const managed = { store, records: () => records, refresh, terminated, enabled, dataDirectory,
    resolveDataDirectory: async (record, botId) => (await checkedDataDirectory(record, botId)).dir,
    ready() {
      const leaseKey = currentLeaseKey()
      if (leaseKey === null) {
        resumedLease = null
        return hasRead ? undefined : refresh().catch(() => {})
      }
      return hasRead && (resumedLease === leaseKey || !store.resume) ? undefined : refresh().catch(() => {})
    },
    pending: sourceId => pending.has(sourceId) || changing.has(sourceId),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) } }
  return { managed, endpoint, install, view, notify, dispose }
}
