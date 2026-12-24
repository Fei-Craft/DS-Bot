import { call } from '../../../../ds-bot/src/client/api.js'
import { hostText } from '../../../../ds-bot/src/client/i18n.js'
import { useCallback, useEffect, useRef, useState } from 'react'

export const engineCaches = {
  plugins: null,
  inventory: null,
  settings: null,
}

const settingsListeners = new Set()

const revisionOf = view => Number.isInteger(view?.revision) ? view.revision : -1

const mergeSettingsSnapshots = (previous, next) => {
  if (!previous || !Array.isArray(previous.namespaces) || !next || !Array.isArray(next.namespaces)) return next
  const prior = new Map(previous.namespaces.filter(view => view && typeof view.ns === 'string').map(view => [view.ns, view]))
  const present = new Set()
  const namespaces = next.namespaces.map((view) => {
    if (!view || typeof view.ns !== 'string') return view
    present.add(view.ns)
    const old = prior.get(view.ns)
    return old && revisionOf(old) > revisionOf(view) ? old : view
  })
  // Keep a namespace that a delayed full-list response no longer knows about.
  for (const old of previous.namespaces) {
    if (old && typeof old.ns === 'string' && !present.has(old.ns)) namespaces.push(old)
  }
  return { ...next, namespaces }
}

/** Publish one host settings snapshot to every mounted Engine settings view and shared facade. */
export function publishEngineSettings(next) {
  const merged = mergeSettingsSnapshots(engineCaches.settings, next)
  engineCaches.settings = merged
  for (const listener of Array.from(settingsListeners)) {
    try { listener(merged) } catch { /* listener isolation */ }
  }
  return merged
}

export function subscribeEngineSettings(listener) {
  if (typeof listener !== 'function') return () => {}
  settingsListeners.add(listener)
  return () => { settingsListeners.delete(listener) }
}

export function updateEngineSettingsNamespace(view) {
  if (!engineCaches.settings || !view || typeof view.ns !== 'string') return engineCaches.settings
  const existing = engineCaches.settings.namespaces.find(entry => entry?.ns === view.ns)
  if (existing && revisionOf(existing) > revisionOf(view)) return engineCaches.settings
  const namespaces = existing
    ? engineCaches.settings.namespaces.map(entry => (entry.ns === view.ns ? view : entry))
    : [...engineCaches.settings.namespaces, view]
  return publishEngineSettings({ ...engineCaches.settings, namespaces })
}

export function syncEngineSettingsView(view) {
  if (!engineCaches.settings || !view) return engineCaches.settings
  return publishEngineSettings({
    ...engineCaches.settings,
    writable: view.writable,
    namespaces: view.namespaces,
  })
}

export function createEngineSettingsHandlers({
  readOnly,
  settingsData,
  busyKey,
  setBusyKey,
  setError,
  setSettingsData,
  mounted,
  load,
}) {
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
      const nextSettings = updateEngineSettingsNamespace(updated)
      if (mounted.current) {
        if (nextSettings) setSettingsData(nextSettings)
        else setSettingsData(prev => (prev ? {
          ...prev,
          namespaces: prev.namespaces.map(entry => (entry.ns === updated.ns ? updated : entry)),
        } : prev))
      }
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
      if (failure?.code === 'bot/stale') await load()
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
        const nextSettings = updateEngineSettingsNamespace(updated)
        if (mounted.current) {
          if (nextSettings) setSettingsData(nextSettings)
          else setSettingsData(prev => (prev ? {
            ...prev,
            namespaces: prev.namespaces.map(entry => (entry.ns === updated.ns ? updated : entry)),
          } : prev))
        }
      }
      return { ok: true, saved }
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
      if (failure?.code === 'bot/stale') await load()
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

  return { mutateField, saveNamespaces, openConfigFile }
}

export function useEngineSettingsState({ active = true, readOnly = false } = {}) {
  const [settingsData, setSettingsData] = useState(() => engineCaches.settings)
  const [loading, setLoading] = useState(() => Boolean(active && !engineCaches.settings))
  const [busyKey, setBusyKey] = useState('')
  const [error, setError] = useState('')
  const mounted = useRef(true)
  const loadSeq = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => subscribeEngineSettings((next) => {
    if (mounted.current) setSettingsData(next)
  }), [])

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    if (!engineCaches.settings) setLoading(true)
    setError('')
    try {
      const res = await call('engine-settings-list')
      if (seq !== loadSeq.current) return
      const merged = publishEngineSettings(res)
      if (mounted.current) setSettingsData(merged)
    } catch (failure) {
      if (mounted.current && seq === loadSeq.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current && seq === loadSeq.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (active) void load()
  }, [active, load])

  const { mutateField, saveNamespaces, openConfigFile } = createEngineSettingsHandlers({
    readOnly,
    settingsData,
    busyKey,
    setBusyKey,
    setError,
    setSettingsData,
    mounted,
    load,
  })

  return { settingsData, loading, busyKey, error, load, mutateField, saveNamespaces, openConfigFile }
}
