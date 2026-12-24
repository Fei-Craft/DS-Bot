import { call } from '../../../../ds-bot/src/client/api.js'
import { hostText } from '../../../../ds-bot/src/client/i18n.js'
import { useCallback, useEffect, useRef, useState } from 'react'

export const engineCaches = {
  plugins: null,
  inventory: null,
  settings: null,
}

const settingsListeners = new Set()

/** Publish one host settings snapshot to every mounted Engine settings view and shared facade. */
export function publishEngineSettings(next) {
  engineCaches.settings = next
  for (const listener of Array.from(settingsListeners)) {
    try { listener(next) } catch { /* listener isolation */ }
  }
}

export function subscribeEngineSettings(listener) {
  if (typeof listener !== 'function') return () => {}
  settingsListeners.add(listener)
  return () => { settingsListeners.delete(listener) }
}

export function updateEngineSettingsNamespace(view) {
  if (!engineCaches.settings || !view || typeof view.ns !== 'string') return
  const namespaces = engineCaches.settings.namespaces.some(entry => entry.ns === view.ns)
    ? engineCaches.settings.namespaces.map(entry => (entry.ns === view.ns ? view : entry))
    : [...engineCaches.settings.namespaces, view]
  publishEngineSettings({ ...engineCaches.settings, namespaces })
}

export function syncEngineSettingsView(view) {
  if (!engineCaches.settings || !view) return
  publishEngineSettings({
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
      updateEngineSettingsNamespace(updated)
      if (mounted.current) {
        setSettingsData(prev => (prev ? {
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
        updateEngineSettingsNamespace(updated)
        if (mounted.current) {
          setSettingsData(prev => (prev ? {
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

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => subscribeEngineSettings((next) => {
    if (mounted.current) setSettingsData(next)
  }), [])

  const load = useCallback(async () => {
    if (!engineCaches.settings) setLoading(true)
    setError('')
    try {
      const res = await call('engine-settings-list')
      publishEngineSettings(res)
      if (mounted.current) setSettingsData(res)
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setLoading(false)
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
