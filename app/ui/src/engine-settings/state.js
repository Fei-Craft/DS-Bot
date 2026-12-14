import { call } from '../../../../ds-bot/src/client/api.js'
import { hostText } from '../../../../ds-bot/src/client/i18n.js'
import { useCallback, useEffect, useRef, useState } from 'react'

export const engineCaches = {
  plugins: null,
  inventory: null,
  settings: null,
}

// Shared cache coordination across hook instances:
// - `settingsLoadSeq` / `settingsAppliedLoadSeq` prevent older sibling or unmounted loads from
//   regressing `engineCaches.settings`, while each instance keeps its own `loadSeqRef` for
//   `loading` and `error` so sibling consumers never starve.
// - `namespaceWriteEpoch` tracks local mutations per namespace so protecting a locally written
//   namespace during an overlapping load never blocks a legitimate server revision reset on
//   another namespace.
let settingsLoadSeq = 0
let settingsAppliedLoadSeq = 0
let settingsWriteEpoch = 0
const namespaceWriteEpoch = new Map()
const settingsSubscribers = new Set()

function publishSettingsCache(next) {
  engineCaches.settings = next
  for (const notify of settingsSubscribers) notify(next)
}

function mergeNamespaceEntry(prev, next) {
  if (!prev) return next
  if (!next) return prev
  if (Number.isInteger(prev.revision) && Number.isInteger(next.revision) && prev.revision > next.revision) {
    return prev
  }
  return next
}

export function mergeEngineSettingsSnapshot(prev, incoming, writtenNamespaces = null) {
  if (!prev || !incoming) return incoming ?? prev
  if (!Array.isArray(prev.namespaces) || !Array.isArray(incoming.namespaces)) return incoming
  const prevByNs = new Map(prev.namespaces.map(entry => [entry?.ns, entry]))
  return {
    ...incoming,
    namespaces: incoming.namespaces.map((entry) => {
      const prevEntry = prevByNs.get(entry?.ns)
      if (writtenNamespaces && !writtenNamespaces.has(entry?.ns)) return entry
      return mergeNamespaceEntry(prevEntry, entry)
    }),
  }
}

export function useEngineSettingsState({ active = true, readOnly = false } = {}) {
  const [settingsData, setSettingsData] = useState(() => engineCaches.settings)
  const [loading, setLoading] = useState(() => Boolean(active && !engineCaches.settings))
  const [busyKey, setBusyKey] = useState('')
  const [error, setError] = useState('')
  const mounted = useRef(true)
  const loadSeqRef = useRef(0)

  useEffect(() => {
    mounted.current = true
    const onUpdate = (next) => {
      if (mounted.current) setSettingsData(next)
    }
    settingsSubscribers.add(onUpdate)
    if (engineCaches.settings) setSettingsData(engineCaches.settings)
    return () => {
      mounted.current = false
      settingsSubscribers.delete(onUpdate)
    }
  }, [])

  const applyNamespaceUpdate = (updated) => {
    const epoch = ++settingsWriteEpoch
    if (updated?.ns) namespaceWriteEpoch.set(updated.ns, epoch)
    const base = engineCaches.settings
    if (base && Array.isArray(base.namespaces)) {
      publishSettingsCache({
        ...base,
        namespaces: base.namespaces.map(entry => (entry.ns === updated.ns ? mergeNamespaceEntry(entry, updated) : entry)),
      })
    } else if (mounted.current) {
      setSettingsData(prev => (prev ? {
        ...prev,
        namespaces: prev.namespaces.map(entry => (entry.ns === updated.ns ? mergeNamespaceEntry(entry, updated) : entry)),
      } : prev))
    }
  }

  const load = useCallback(async ({ preserveError = false } = {}) => {
    const localSeq = ++loadSeqRef.current
    const globalSeq = ++settingsLoadSeq
    const startWriteEpoch = settingsWriteEpoch
    if (!engineCaches.settings) setLoading(true)
    if (!preserveError) setError('')
    try {
      const res = await call('engine-settings-list')
      if (engineCaches.settings && globalSeq < settingsAppliedLoadSeq) {
        if (localSeq === loadSeqRef.current && mounted.current) setSettingsData(engineCaches.settings)
        return
      }
      settingsAppliedLoadSeq = globalSeq
      let next = res
      if (startWriteEpoch !== settingsWriteEpoch && engineCaches.settings) {
        const writtenNamespaces = new Set()
        for (const [ns, epoch] of namespaceWriteEpoch) {
          if (epoch > startWriteEpoch) writtenNamespaces.add(ns)
        }
        next = mergeEngineSettingsSnapshot(engineCaches.settings, res, writtenNamespaces)
      }
      publishSettingsCache(next)
    } catch (failure) {
      if (localSeq === loadSeqRef.current && mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (localSeq === loadSeqRef.current && mounted.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (active) void load()
  }, [active, load])

  const mutateField = async (descriptor, op) => {
    if (busyKey || readOnly || !settingsData?.writable) return
    const key = `cfg:${descriptor.ns}:${op.path.join('.')}`
    setBusyKey(key)
    setError('')
    try {
      const updated = await call('engine-settings-mutate', {
        ns: descriptor.ns,
        ops: [op],
        expectedRevision: descriptor.revision,
      })
      applyNamespaceUpdate(updated)
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
      if (failure?.code === 'bot/stale') await load({ preserveError: true })
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const saveNamespaces = async (batch) => {
    if (busyKey || readOnly || !settingsData?.writable || !Array.isArray(batch) || batch.length === 0) return { ok: false, saved: [] }
    setBusyKey('cfg:batch')
    setError('')
    const saved = []
    try {
      for (const { descriptor, ops, expectedRevision } of batch) {
        if (!Array.isArray(ops) || ops.length === 0) continue
        const updated = await call('engine-settings-mutate', {
          ns: descriptor.ns,
          ops,
          expectedRevision: expectedRevision ?? descriptor.revision,
        })
        saved.push(descriptor.ns)
        applyNamespaceUpdate(updated)
      }
      return { ok: true, saved }
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
      if (failure?.code === 'bot/stale') await load({ preserveError: true })
      return { ok: false, saved, stale: failure?.code === 'bot/stale' }
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const openConfigFile = async () => {
    if (busyKey || !settingsData?.documentPath) return
    setBusyKey('cfg:open-file')
    setError('')
    try {
      await call('engine-settings-open-file')
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  return { settingsData, loading, busyKey, error, load, mutateField, saveNamespaces, openConfigFile }
}
