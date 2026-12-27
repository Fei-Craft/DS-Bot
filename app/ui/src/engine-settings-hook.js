// Builds the reactive `dsh` prop consumed by `SettingsDialog`. Kept in its own
// module so `settings-entry-lazy.js` can load it alongside `SettingsDialog`
// without pulling the extension settings directory into the cold-start bundle.
import { Suspense, createElement as h, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { PAGE_LOADING } from '../../../ds-bot/src/client/motion.js'
import { pluginRuntime, usePlugins } from './plugin-runtime.js'
import { LANGUAGE_OPTIONS, getAppLocale } from './locale.js'
import {
  PLUGINS_BUNDLE_CONFIG_SLOT,
  SETTINGS_GENERAL_GROUP_ITEM_SLOTS,
  SETTINGS_GENERAL_ITEM_SLOT,
  SETTINGS_SECTION_ICON_SLOT,
  SETTINGS_SECTION_SLOT,
  SlotComponent,
  SlotErrorBoundary,
  slots as defaultSlots,
  useSlotEntries,
} from './slots.js'

export const SETTINGS_ACTION_SLOT = 'settings.action'

const ALL_GENERAL_SLOTS = [SETTINGS_GENERAL_ITEM_SLOT, ...SETTINGS_GENERAL_GROUP_ITEM_SLOTS]
// DSH sections replaced wholesale by DS Bot's own pages (unreachable via `page: 'dsh'`).
const UNREACHABLE_DSH_SECTIONS = new Set(['general', 'models', 'engine-diagnostics'])

const settingsChildAnchor = (section, childName, entry) =>
  'dsh-row-' + encodeURIComponent(JSON.stringify([section.id, childName, entry.pluginId ?? null, entry.id]))

const LazyFallback = () => h('div', { className: 'dsb-engine-loading', role: 'status', [PAGE_LOADING]: '' }, t('Loading…'))

function renderSlotComponent(entry, props, slotName, isLazy = true, registry = defaultSlots) {
  const Component = entry.component
  const isExternalSection = slotName.startsWith(`${SETTINGS_SECTION_SLOT}:`) && entry.pluginId !== 'ds-bot.engine-settings'
  const wrapChild = isExternalSection && entry.children ? (name, child, view) =>
    Object.hasOwn(entry.children, name) && typeof child.id === 'string'
      ? h('div', { key: child.order, tabIndex: -1, 'data-dsh-settings-anchor': settingsChildAnchor(entry, name, child) }, view)
      : null
    : undefined
  const inner = h(SlotComponent, { entry, owner: props, registry, wrapChild })
  const child = isExternalSection
    ? h(PluginSettingsSurface, { anchor: props.subTarget, jump: props.jump }, inner)
    : inner
  return h(SlotErrorBoundary, {
    slotName,
    resetKey: slotName,
    pluginId: entry.pluginId,
    runtime: entry.runtime,
    onRetry: () => {
      Component?.reset?.()
      entry.onRetry?.()
    },
  }, isLazy ? h(Suspense, { fallback: h(LazyFallback) }, child) : child)
}

function PluginSettingsSurface({ anchor, jump, children }) {
  const surface = useRef(null)
  const focusedKey = useRef(null)
  useEffect(() => {
    if (typeof anchor !== 'string' || !anchor.startsWith('dsh-row-')) {
      focusedKey.current = null
      return
    }
    const key = `${jump ?? 0}:${anchor}`
    if (focusedKey.current === key) return
    const target = [...(surface.current?.querySelectorAll('[data-dsh-settings-anchor]') ?? [])]
      .find(node => node.dataset.dshSettingsAnchor === anchor)
    if (!target) return
    focusedKey.current = key
    target.scrollIntoView?.({ block: 'nearest' })
    target.focus?.({ preventScroll: true })
  }, [anchor, jump, children])
  return h('div', { ref: surface, className: 'dsb-dsh-plugin-surface' }, children)
}

export function createExtensionSettingsDirectory({ registry, sectionEntries, itemEntries, bundleEntries, plugins, readOnly, baseProps = {} }) {
  const byId = new Map(plugins.map(plugin => [plugin.id, plugin]))
  const records = new Map()

  const add = (entry, name, kind, destination, parentLabel) => {
    const owner = byId.get(entry.pluginId)
    if (!owner || owner.id === 'ds-bot.engine-settings' || typeof entry.id !== 'string' || !entry.id) return
    // A keyed bundle seat belongs only to its package, never a matching prefix
    // or label declared by some other installed package.
    if (kind === 'bundle' && entry.key !== (owner.packageName ?? owner.id)) return
    const id = JSON.stringify([kind, owner.id, destination?.page ?? null, name, entry.id])
    if (records.has(id)) return
    const descriptor = Object.freeze({
      id,
      kind,
      label: sectionLabel(entry),
      pluginId: owner.id,
      packageName: owner.packageName,
      ...(parentLabel ? { parentLabel } : {}),
      ...(destination ? { destination: Object.freeze(destination) } : {}),
    })
    records.set(id, { descriptor, entry, name })
  }

  if (!readOnly) {
    for (const section of sectionEntries) {
      if (UNREACHABLE_DSH_SECTIONS.has(section.id)) continue
      add(section, SETTINGS_SECTION_SLOT, 'section', { page: 'dsh', id: section.id })
      for (const childName of Object.keys(section.children ?? {})) {
        for (const child of registry.list(childName)) {
          const anchor = settingsChildAnchor(section, childName, child)
          add(child, childName, 'section', { page: 'dsh', id: `${section.id}:${anchor}`, anchor }, sectionLabel(section))
        }
      }
    }
    for (const { slot, entry: item, address } of itemEntries) {
      const anchorId = address ?? item.id
      // Some contributions intentionally override native rows with a null view.
      if (anchorId === 'font-size' && sectionEntries.some(section => section.id === 'font' && section.pluginId === item.pluginId)) continue
      const page = ['appearance', 'font-size'].includes(anchorId) ? 'appearance' : 'general'
      const destination = anchorId === 'session-log-deepseek' ? { page: 'privacy' } : { page, id: anchorId, anchor: anchorId }
      add(item, slot, 'general', destination)
    }
    for (const bundle of bundleEntries) add(bundle, PLUGINS_BUNDLE_CONFIG_SLOT, 'bundle')
  }

  const settingsDirectory = Object.freeze([...records.values()].map(record => record.descriptor))
  return {
    settingsDirectory,
    extensionSettings(plugin) {
      // Engine bundle records identify their package by name; Window
      // plugin records carry runtime id and packageName separately.
      const { id, packageName = id ? undefined : plugin?.name } = plugin ?? {}
      const owned = settingsDirectory.filter(entry => (id && entry.pluginId === id)
        || (packageName && entry.packageName === packageName)
        || (id && entry.packageName === id))
      const shortcutPackage = '@klarkxy/dsh-shortcuts'
      if (!readOnly && owned.length === 0 && (packageName === shortcutPackage || id === shortcutPackage)) {
        return [{
          id: 'ds-bot.native-shortcuts',
          kind: 'section',
          label: t('DS Bot Shortcuts (native fallback)'),
          destination: { page: 'shortcuts' },
        }]
      }
      return owned
    },
    renderExtensionSetting(descriptor, props = {}) {
      const record = records.get(descriptor?.id)
      if (readOnly || props.readOnly || !record || record.descriptor !== descriptor
        || !registry.list(record.name).includes(record.entry)) return null
      if (descriptor.destination) {
        if (typeof props.open === 'function') {
          return h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => props.open(descriptor.destination) }, t('Open settings'))
        }
        return null
      }
      if (record.descriptor.kind !== 'bundle') return null
      const bundle = props.bundle ?? (record.descriptor.packageName
        ? { name: record.descriptor.packageName, id: record.descriptor.pluginId, packageName: record.descriptor.packageName }
        : undefined)
      const merged = {
        ...baseProps,
        ...props,
        ...(bundle ? { bundle } : {}),
        readOnly: Boolean(readOnly || props.readOnly),
      }
      return h('div', { className: 'dsb-dsh-plugin-surface' }, renderSlotComponent(
        record.entry, merged, `${record.name}:${record.entry.id}`, record.entry.meta?.sync !== true, registry))
    },
  }
}

function sectionLabel(entry) {
  if (entry.meta?.labelKey) return t(entry.meta.labelKey)
  const label = entry.meta?.label ?? entry.options?.label
  try {
    return String((typeof label === 'function' ? label() : label) ?? entry.id)
  } catch {
    return entry.id
  }
}

/**
 * Builds the reactive `dsh` prop consumed by `SettingsDialog`.
 * Sets `ownWindow: true` so `AppearancePage` retains desktop-owned theme/font/material controls.
 */
if (ALL_GENERAL_SLOTS.length !== 6) {
  throw new Error(`useDshSettingsBridge expects 6 general slots, got ${ALL_GENERAL_SLOTS.length}; update explicit useSlotEntries calls`)
}

export function useDshSettingsBridge(registry = defaultSlots, extraProps = {}) {
  const sectionEntries = useSlotEntries(registry, SETTINGS_SECTION_SLOT)
  const iconEntries = useSlotEntries(registry, SETTINGS_SECTION_ICON_SLOT)
  // Fixed 6-slot list: explicit hook calls satisfy static react/rules-of-hooks linting.
  const groupItemLists = [
    useSlotEntries(registry, ALL_GENERAL_SLOTS[0]),
    useSlotEntries(registry, ALL_GENERAL_SLOTS[1]),
    useSlotEntries(registry, ALL_GENERAL_SLOTS[2]),
    useSlotEntries(registry, ALL_GENERAL_SLOTS[3]),
    useSlotEntries(registry, ALL_GENERAL_SLOTS[4]),
    useSlotEntries(registry, ALL_GENERAL_SLOTS[5]),
  ]
  const actionEntries = useSlotEntries(registry, SETTINGS_ACTION_SLOT)
  const bundleEntries = useSlotEntries(registry, PLUGINS_BUNDLE_CONFIG_SLOT)
  const settingsVersion = useSyncExternalStore(registry.subscribeSettings, registry.getSettingsVersion, registry.getSettingsVersion)
  const runtime = extraProps.runtime ?? pluginRuntime
  const plugins = usePlugins(runtime)

  const readOnly = Boolean(extraProps.readOnly)
  const surfaceMode = extraProps.surfaceMode ?? 'bot'
  const localeVersion = extraProps.localeVersion ?? 0
  const onRestoredSession = extraProps.onRestoredSession
  const onOpenClassicSession = extraProps.onOpenClassicSession
  const onStartPresetCreator = extraProps.onStartPresetCreator

  return useMemo(() => {
    void localeVersion
    void settingsVersion
    const canShowEntry = entry => !readOnly || entry.pluginId === 'ds-bot.engine-settings'
    const effectiveEntries = (entries, show) => {
      const seen = new Set()
      return entries.filter(entry => {
        if (typeof entry.id !== 'string' || !entry.id || seen.has(entry.id) || !show(entry)) return false
        seen.add(entry.id)
        return true
      })
    }
    const visibleSectionEntries = effectiveEntries(sectionEntries, entry =>
      canShowEntry(entry) && (!entry.meta?.surface || entry.meta.surface === surfaceMode))
    const visibleGeneralLists = ALL_GENERAL_SLOTS.map((slot, i) => [slot, effectiveEntries(groupItemLists[i], canShowEntry)])
    const failedEnginePlugin = plugins.find(p => p.id === 'ds-bot.engine-settings' && p.status === 'error')
    const sections = visibleSectionEntries.map(entry => ({
      id: entry.id,
      label: sectionLabel(entry),
    }))
    if (failedEnginePlugin && !sections.some(s => s.id === 'plugins')) {
      sections.push({ id: 'plugins', label: t('Plugins') })
    }
    // `settings.general.item` leads `ALL_GENERAL_SLOTS` so built-in rows keep their plain
    // ids and can never be shadowed by grouped slots. Later cross-slot id collisions get a
    // qualified `id@slot` address so sibling group items are not dropped either.
    const itemByAddress = new Map()
    for (const [slot, list] of visibleGeneralLists) {
      for (const entry of list) {
        const address = itemByAddress.has(entry.id) ? `${entry.id}@${slot}` : entry.id
        if (!itemByAddress.has(address)) itemByAddress.set(address, { slot, entry, address })
      }
    }
    const itemEntries = [...itemByAddress.values()]
    const items = itemEntries.map(({ address, slot }) => ({ id: address, slot }))

    const baseProps = { surfaceMode, runtime, onRestoredSession, onOpenClassicSession, onStartPresetCreator }
    const directory = createExtensionSettingsDirectory({
      registry, sectionEntries: visibleSectionEntries, itemEntries, bundleEntries, plugins, readOnly, baseProps,
    })

    const byName = {
      [SETTINGS_SECTION_SLOT]: visibleSectionEntries,
      [SETTINGS_SECTION_ICON_SLOT]: iconEntries,
      [SETTINGS_ACTION_SLOT]: actionEntries,
    }
    for (const [slot, list] of visibleGeneralLists) byName[slot] = list

    const locale = getAppLocale()
    return {
      ownWindow: true,
      pluginSubTarget: true,
      language: locale?.getLocale ? {
        value: locale.getLocale().preference,
        options: LANGUAGE_OPTIONS.map(([id, nativeLabel]) => [id, nativeLabel ?? t('System default')]),
        save: id => locale.setLocale(id),
      } : undefined,
      surfaceMode,
      sections,
      items,
      ...directory,
      renderSlot(name, props = {}, options = {}) {
        const list = byName[name] ?? []
        const { only, fallback = null } = options
        if (only !== undefined) {
          let match = list.find(entry => entry.id === only)
          const byAddress = itemByAddress.get(only)
          if (!match && byAddress?.slot === name && list.includes(byAddress.entry)) match = byAddress.entry
          if (!match) {
            if (name === SETTINGS_SECTION_SLOT && only === 'plugins' && failedEnginePlugin) {
              return h('div', { className: 'dsb-slot-error', role: 'alert' },
                h('span', null, failedEnginePlugin.error || t('This view could not be shown.')),
                h('button', {
                  type: 'button',
                  className: 'bt-soft bt-soft-sm',
                  onClick: () => { runtime.retry(failedEnginePlugin.id) },
                }, t('Retry')))
            }
            return fallback
          }
          const isPluginManager = name === SETTINGS_SECTION_SLOT && match.pluginId === 'ds-bot.engine-settings' && only === 'plugins'
          const merged = { ...props, readOnly, surfaceMode, runtime, onRestoredSession, onOpenClassicSession, onStartPresetCreator, ...(isPluginManager ? directory : {}) }
          return renderSlotComponent(match, merged, `${name}:${only}`, match.meta?.sync !== true, registry)
        }
        if (list.length === 0) return fallback
        return list.map((entry, idx) => h('span', { key: entry.id ?? idx, className: 'dsb-slot-item' },
          renderSlotComponent(entry, { ...props, readOnly, surfaceMode, runtime, onRestoredSession, onOpenClassicSession, onStartPresetCreator }, `${name}:${entry.id ?? idx}`, entry.meta?.sync !== true, registry)))
      },
    }
  }, [sectionEntries, iconEntries, ...groupItemLists, actionEntries, bundleEntries, settingsVersion, plugins, registry, runtime, readOnly, surfaceMode, localeVersion, onRestoredSession, onOpenClassicSession, onStartPresetCreator])
}
