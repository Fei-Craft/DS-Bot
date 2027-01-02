// Bridges UI plugin slot registrations (`settings.section`, `settings.section.icon`,
// `settings.general.item`, `settings.action`) into `SettingsDialog`'s `dsh` prop, and
// registers the built-in Engine settings pages and Language control through the plugin runtime.
import { Suspense, createElement as h, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { LANGUAGE_OPTIONS, getAppLocale } from './locale.js'
import { createChunkLoader, createRetryableLazy } from './retryable-lazy.js'
import {
  SETTINGS_GENERAL_ITEM_SLOT,
  SETTINGS_SECTION_ICON_SLOT,
  SETTINGS_SECTION_SLOT,
} from './slots.js'
export const SETTINGS_ACTION_SLOT = 'settings.action'
export { createRetryableLazy }
export { SETTINGS_SECTION_ICON_SLOT }
// The extension settings directory stays in its own module; the Settings entry and the
// `ds-bot.engine-settings` plugin share this chunk, so both reach it through here.
export { createExtensionSettingsDirectory, useDshSettingsBridge } from './engine-settings-hook.js'

const ENGINE_SETTINGS_CHUNK_RE = /\/engine-settings(?:-[^/?#]+)?\.js(?:$|[?#])/i
const defaultLoadEngineSettings = createChunkLoader(
  () => import('./engine-settings.js'),
  ENGINE_SETTINGS_CHUNK_RE,
)
let registeredEngineLazies = []
export function preloadEngineSettingsChunk() {
  if (registeredEngineLazies.length > 0) {
    return Promise.all(registeredEngineLazies.map(lazy => lazy.preload?.().catch(() => null)))
  }
  return defaultLoadEngineSettings(0).catch(() => null)
}
const LazySelectMenu = createRetryableLazy(
  createChunkLoader(
    () => import('../../../ds-bot/src/client/select-menu.js'),
    /\/select-menu(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  ),
  mod => mod.SelectMenu,
)

/**
 * Synchronous Language switcher rendered inside `Settings → General → Basics`.
 */
export function LanguageGeneralItem({ SelectMenu } = {}) {
  const service = getAppLocale()
  const [preference, setPreference] = useState(() => service?.getLocale?.().preference ?? 'auto')
  useEffect(() => {
    if (!service?.subscribe) return undefined
    setPreference(service.getLocale().preference)
    return service.subscribe(next => setPreference(next.preference))
  }, [service])
  if (!service) return null
  const menuProps = {
    'aria-label': t('Language'),
    value: preference,
    options: LANGUAGE_OPTIONS.map(([id, nativeLabel]) => ({ value: id, label: nativeLabel ?? t('System default') })),
    onChange: next => { service.setLocale(next) },
  }
  return h('div', { className: 'bt-set-row' },
    h('div', { className: 'bt-set-copy' }, h('span', null, t('Language'))),
    h('div', { className: 'bt-set-control' },
      SelectMenu ? h(SelectMenu, menuProps) : h(Suspense, { fallback: null }, h(LazySelectMenu, menuProps))))
}

function isLoopbackPage() {
  if (globalThis.dsBotApp) return true
  const host = globalThis.location?.hostname
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

let documentSupportCache = null

/**
 * Header action inside `SettingsDialog` (`settings.action::open-document`) that opens
 * the profile's local DSH configuration file in the system editor on loopback pages.
 */
export function OpenDocumentAction({ readOnly = false }) {
  const loopback = isLoopbackPage()
  const [status, setStatus] = useState(() => (!loopback || readOnly ? 'unavailable' : (documentSupportCache ?? 'loading')))
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState(false)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (!loopback || readOnly) {
      setStatus('unavailable')
      return
    }
    if (documentSupportCache === 'ready') {
      setStatus('ready')
      return
    }
    let cancelled = false
    void call('engine-settings-list').then((res) => {
      if (cancelled || !mounted.current) return
      const ready = Boolean(res?.available && res?.writable && typeof res?.documentPath === 'string' && res.documentPath.trim() !== '')
      const next = ready ? 'ready' : 'unavailable'
      documentSupportCache = next
      setStatus(next)
    }, () => {
      if (!cancelled && mounted.current) setStatus('unavailable')
    })
    return () => { cancelled = true }
  }, [loopback, readOnly])

  if (status !== 'ready' || readOnly) return null

  const openDocument = async () => {
    if (opening) return
    setOpening(true)
    setError(false)
    try {
      await call('engine-settings-open-file')
    } catch {
      if (mounted.current) setError(true)
    } finally {
      if (mounted.current) setOpening(false)
    }
  }

  return h('div', { className: 'bt-doc-action' },
    error ? h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, t('Could not open the settings file')) : null,
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: opening, onClick: () => { void openDocument() } }, t('Open settings file')))
}

export function applyEngineSettingsPlugin(ctx, { loadEngineSettings = defaultLoadEngineSettings } = {}) {
  const loadWithRetry = attempt => loadEngineSettings(attempt + (ctx.retryCount ?? 0))
  const LazyAccountSection = createRetryableLazy(loadWithRetry, mod => mod.AccountSettingsPage)
  const LazyWebSearchSection = createRetryableLazy(loadWithRetry, mod => mod.WebSearchSettingsPage)
  const LazyPluginsSection = createRetryableLazy(loadWithRetry, mod => mod.PluginsSettingsPage)
  const LazyEngineDiagnosticsSection = createRetryableLazy(loadWithRetry, mod => mod.EngineDiagnosticsSection)
  const LazyAgentPresetsSection = createRetryableLazy(loadWithRetry, mod => mod.AgentPresetsSettingsPage)
  const LazyArchivedSessionsSection = createRetryableLazy(loadWithRetry, mod => mod.ArchivedSessionsPage)
  const LazyDefaultPermissionItem = createRetryableLazy(loadWithRetry, mod => mod.DefaultPermissionPresetItem)
  const LazyNotificationsItem = createRetryableLazy(loadWithRetry, mod => mod.NotificationsRow)
  let ownedLazies = null
  if (loadEngineSettings === defaultLoadEngineSettings) {
    ownedLazies = [
      LazyAccountSection,
      LazyWebSearchSection,
      LazyPluginsSection,
      LazyEngineDiagnosticsSection,
      LazyAgentPresetsSection,
      LazyArchivedSessionsSection,
      LazyDefaultPermissionItem,
      LazyNotificationsItem,
    ]
    registeredEngineLazies = ownedLazies
  }

  ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'account', priority: 10, meta: { labelKey: 'Account' } }, LazyAccountSection)
  ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'web-search', priority: 15, meta: { labelKey: 'Web search' } }, LazyWebSearchSection)
  ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'plugins', priority: 20, meta: { labelKey: 'Plugins' } }, LazyPluginsSection)
  ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'engine-diagnostics', priority: 25, meta: { labelKey: 'Engine diagnostics' } }, LazyEngineDiagnosticsSection)
  ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'agent-presets', priority: 30, meta: { labelKey: 'Agent presets' } }, LazyAgentPresetsSection)
  ctx.slot({ name: SETTINGS_SECTION_SLOT, id: 'archived-sessions', priority: 40, meta: { labelKey: 'Archived sessions', surface: 'agent' } }, LazyArchivedSessionsSection)
  ctx.slot({ name: SETTINGS_GENERAL_ITEM_SLOT, id: 'language', priority: 1, meta: { sync: true } }, LanguageGeneralItem)
  ctx.slot({ name: SETTINGS_GENERAL_ITEM_SLOT, id: 'notifications', priority: 5 }, LazyNotificationsItem)
  ctx.slot({ name: SETTINGS_GENERAL_ITEM_SLOT, id: 'permission', priority: 10 }, LazyDefaultPermissionItem)
  ctx.slot({ name: SETTINGS_ACTION_SLOT, id: 'open-document', priority: 0, meta: { sync: true } }, OpenDocumentAction)
  return () => {
    if (ownedLazies !== null && registeredEngineLazies === ownedLazies) registeredEngineLazies = []
  }
}

/**
 * Registers the built-in Engine settings sections and General items as a UI plugin.
 * Heavy settings components are lazy-loaded only when the user opens a section, and
 * `pages` lets the runtime defer plugin activation until Settings opens.
 */
export function registerEngineSettingsPlugin(runtime, { pages, loadEngineSettings = defaultLoadEngineSettings } = {}) {
  return runtime.use({
    id: 'ds-bot.engine-settings',
    name: 'Engine settings',
    ...(Array.isArray(pages) ? { pages } : {}),
  }, ctx => applyEngineSettingsPlugin(ctx, { loadEngineSettings }))
}
