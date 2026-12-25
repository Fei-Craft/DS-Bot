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
let settingsClock = 0
let listOrder = 0
let lastAppliedListOrder = 0
const namespaceTouchedAt = new Map()

/** Ticket for an in-flight full-list read, used to reject stale or removed namespaces. */
export function beginEngineSettingsList() {
  return Object.freeze({ order: ++listOrder, startedAt: settingsClock })
}

const isListTicket = token => Boolean(token && Number.isInteger(token.order) && Number.isInteger(token.startedAt))

const mergeSettingsSnapshots = (previous, next, token) => {
  if (!previous || !Array.isArray(previous.namespaces) || !next || !Array.isArray(next.namespaces)) return next
  const prior = new Map(previous.namespaces.filter(view => view && typeof view.ns === 'string').map(view => [view.ns, view]))
  const present = new Set()
  const namespaces = next.namespaces.map((view) => {
    if (!view || typeof view.ns !== 'string') return view
    present.add(view.ns)
    const old = prior.get(view.ns)
    if (!old) return view
    if (revisionOf(old) > revisionOf(view)) return old
    // A namespace written after this list request began knows newer host state.
    if ((namespaceTouchedAt.get(view.ns) ?? -Infinity) > token.startedAt) return old
    return view
  })
  for (const old of previous.namespaces) {
    // Keep only namespaces updated after the request began; a fresh list that
    // omits an untouched namespace reflects its removal on the host.
    if (old && typeof old.ns === 'string' && !present.has(old.ns)
      && (namespaceTouchedAt.get(old.ns) ?? -Infinity) > token.startedAt) namespaces.push(old)
  }
  return { ...next, namespaces }
}

function applyEngineSettings(next, { token = null, list = true } = {}) {
  const effective = list
    ? (isListTicket(token) ? token : beginEngineSettingsList())
    : Object.freeze({ order: 0, startedAt: settingsClock })
  if (list && effective.order < lastAppliedListOrder) return engineCaches.settings ?? next
  const previous = engineCaches.settings
  const merged = mergeSettingsSnapshots(previous, next, effective)
  const previousById = new Map((previous?.namespaces ?? [])
    .filter(view => view && typeof view.ns === 'string')
    .map(view => [view.ns, view]))
  const appliedAt = ++settingsClock
  const present = new Set()
  for (const view of merged?.namespaces ?? []) {
    if (!view || typeof view.ns !== 'string') continue
    present.add(view.ns)
    if (previousById.get(view.ns) !== view) namespaceTouchedAt.set(view.ns, appliedAt)
  }
  for (const ns of Array.from(namespaceTouchedAt.keys())) {
    if (!present.has(ns)) namespaceTouchedAt.delete(ns)
  }
  if (list) lastAppliedListOrder = Math.max(lastAppliedListOrder, effective.order)
  engineCaches.settings = merged
  for (const listener of Array.from(settingsListeners)) {
    try { listener(merged) } catch { /* listener isolation */ }
  }
  return merged
}

/** Publish one host settings snapshot to every mounted Engine settings view and shared facade. */
export function publishEngineSettings(next, token) {
  return applyEngineSettings(next, { token, list: true })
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
  return applyEngineSettings({ ...engineCaches.settings, namespaces }, { list: false })
}

export function syncEngineSettingsView(view, token) {
  if (!engineCaches.settings || !view) return engineCaches.settings
  const next = {
    ...engineCaches.settings,
    writable: view.writable === true,
    namespaces: view.namespaces,
  }
  if (typeof view.documentPath === 'string' && view.documentPath !== '') {
    next.documentPath = view.documentPath
    next.hasDocument = true
  } else if (view.hasDocument === true) {
    next.hasDocument = true
  } else {
    delete next.documentPath
    next.hasDocument = false
  }
  return applyEngineSettings(next, { token, list: true })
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
    const listTicket = beginEngineSettingsList()
    if (!engineCaches.settings) setLoading(true)
    setError('')
    try {
      const res = await call('engine-settings-list')
      if (seq !== loadSeq.current) return
      const merged = publishEngineSettings(res, listTicket)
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
