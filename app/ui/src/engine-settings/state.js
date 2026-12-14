import { call } from '../../../../ds-bot/src/client/api.js'
import { hostText } from '../../../../ds-bot/src/client/i18n.js'
import { useCallback, useEffect, useRef, useState } from 'react'

export const engineCaches = {
  plugins: null,
  inventory: null,
  settings: null,
}

let settingsWriteEpoch = 0

function mergeNamespaceEntry(prev, next) {
  if (!prev) return next
  if (!next) return prev
  if (Number.isInteger(prev.revision) && Number.isInteger(next.revision) && prev.revision > next.revision) {
    return prev
  }
  return next
}

export function mergeEngineSettingsSnapshot(prev, incoming) {
  if (!prev || !incoming) return incoming ?? prev
  if (!Array.isArray(prev.namespaces) || !Array.isArray(incoming.namespaces)) return incoming
  const prevByNs = new Map(prev.namespaces.map(entry => [entry?.ns, entry]))
  return {
    ...incoming,
    namespaces: incoming.namespaces.map(entry => mergeNamespaceEntry(prevByNs.get(entry?.ns), entry)),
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
    return () => { mounted.current = false }
  }, [])

  const applyNamespaceUpdate = (updated) => {
    settingsWriteEpoch += 1
    if (engineCaches.settings) {
      engineCaches.settings = {
        ...engineCaches.settings,
        namespaces: engineCaches.settings.namespaces.map(entry => (entry.ns === updated.ns ? mergeNamespaceEntry(entry, updated) : entry)),
      }
    }
    if (mounted.current) {
      setSettingsData(prev => (prev ? {
        ...prev,
        namespaces: prev.namespaces.map(entry => (entry.ns === updated.ns ? mergeNamespaceEntry(entry, updated) : entry)),
      } : prev))
    }
  }

  const load = useCallback(async ({ preserveError = false } = {}) => {
    const seq = ++loadSeqRef.current
    const startWriteEpoch = settingsWriteEpoch
    if (!engineCaches.settings) setLoading(true)
    if (!preserveError) setError('')
    try {
      const res = await call('engine-settings-list')
      if (seq !== loadSeqRef.current) return
      const next = startWriteEpoch === settingsWriteEpoch
        ? res
        : mergeEngineSettingsSnapshot(engineCaches.settings, res)
      engineCaches.settings = next
      if (mounted.current) setSettingsData(next)
    } catch (failure) {
      if (seq === loadSeqRef.current && mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (seq === loadSeqRef.current && mounted.current) setLoading(false)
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
