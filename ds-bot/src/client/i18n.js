// Interface copy follows the active locale. Keys are the English text so English needs no
// dictionary; `zh`, `zh-TW`, `ja`, `ko`, `es`, `fr` and `de` load dynamically on demand.
// Single-file consumers (such as the DSH plugin bundle) import `./locales/all.js` to
// pre-register every pack synchronously.

import { LOCALE_CATALOG, matchSupportedLocale, resolveLocale } from '../shared/locales.js'

export const NAMESPACE = 'ds-bot'

export const LANGUAGES = /* @__PURE__ */ (() => LOCALE_CATALOG
  .filter(entry => entry.id !== 'en' && entry.id !== 'zh')
  .map(({ id, label, fallback }) => ({ id, label, fallback })))()

export const DICTIONARY = {}

const HOST_ERROR_TABLE = {}
const LOCAL_AGENT_HOST_ERROR_TABLE = {}
const DSH_LOCALE_PACKS = {}

const DEFAULT_LOCALE_RETRIES = 2
const DEFAULT_LOCALE_RETRY_DELAY_MS = 150

const lastFailedChunkUrls = new Map()
const rejectedChunkUrls = new Map()
const localeAttempts = new Map()
let localeTestHooks = null

const chunkUrlPath = (url) => (typeof url === 'string' ? url.split(/[?#]/, 1)[0] : '')

function bustLocaleUrl(url, attempt) {
  if (typeof url !== 'string' || !url) return url
  try {
    const parsed = new URL(url, globalThis.location?.href ?? 'http://localhost/')
    parsed.searchParams.set('retry', String(attempt))
    return parsed.href
  } catch {
    return `${url}${url.includes('?') ? '&' : '?'}retry=${attempt}`
  }
}

const LOCALE_CHUNK_EXCLUSIONS = {
  zh: ['zh-tw', 'zh-tw-runtime'],
  'zh-tw': ['zh-tw-runtime'],
}

function matchesLocaleChunkUrl(candidate, chunkKey) {
  const pathOnly = chunkUrlPath(candidate)
  const slashIdx = pathOnly.lastIndexOf('/')
  if (slashIdx < 0) return false
  const fileName = pathOnly.slice(slashIdx + 1).toLowerCase()
  if (!fileName.endsWith('.js')) return false
  const stem = fileName.slice(0, -3)
  const key = chunkKey.toLowerCase()
  if (stem === key) return true
  if (!stem.startsWith(`${key}-`) || stem.length <= key.length + 1) return false
  return !(LOCALE_CHUNK_EXCLUSIONS[key] ?? []).some(s => stem === s || stem.startsWith(`${s}-`))
}

function findLocaleChunkUrl(error, chunkKey) {
  const rejected = rejectedChunkUrls.get(chunkKey)
  const ok = (url) => !rejected?.has(chunkUrlPath(url)) && matchesLocaleChunkUrl(url, chunkKey)
  for (const candidate of String(error?.message ?? error ?? '').match(/(?:https?|dsh-app|file):\/\/[^\s'")]+/gi) ?? []) {
    if (ok(candidate)) return candidate
  }
  try {
    const entries = globalThis.performance?.getEntriesByType?.('resource') ?? []
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const name = String(entries[i]?.name ?? '')
      if (ok(name)) return name
    }
  } catch { /* ignore */ }
  return null
}

function importLocaleChunk(chunkKey, defaultImport, attempt, isValid) {
  const knownUrl = attempt > 0 ? (lastFailedChunkUrls.get(chunkKey) || findLocaleChunkUrl(null, chunkKey)) : null
  const bustedUrl = knownUrl ? bustLocaleUrl(knownUrl, attempt) : null
  const invoke = localeTestHooks?.importChunk
    ? (url) => localeTestHooks.importChunk(chunkKey, defaultImport, attempt, url)
    : (url) => (url ? import(/* @vite-ignore */ url) : defaultImport())
  return Promise.resolve().then(() => invoke(bustedUrl)).then((mod) => {
    if (bustedUrl && typeof isValid === 'function' && !isValid(mod)) {
      const knownPath = chunkUrlPath(knownUrl)
      if (knownPath) {
        let rejected = rejectedChunkUrls.get(chunkKey)
        if (!rejected) rejectedChunkUrls.set(chunkKey, rejected = new Set())
        rejected.add(knownPath)
        if (chunkUrlPath(lastFailedChunkUrls.get(chunkKey)) === knownPath) lastFailedChunkUrls.delete(chunkKey)
      }
      return invoke(null)
    }
    return mod
  }).catch((err) => {
    const discovered = findLocaleChunkUrl(err, chunkKey)
    if (discovered) lastFailedChunkUrls.set(chunkKey, discovered)
    throw err
  })
}

const loadStdLocale = (key, loader) => async (attempt = 0) => {
  const tag = key.toUpperCase()
  const mod = await importLocaleChunk(key, loader, attempt, m => Boolean(m?.[tag]))
  return {
    dict: mod[tag],
    hostErrors: mod[`HOST_ERRORS_${tag}`],
    localAgentHostErrors: mod[`LOCAL_AGENT_HOST_ERRORS_${tag}`],
    dsh: mod[`DSH_${tag}`],
  }
}

const clearChunkRetryState = (langId) => {
  const key = langId.toLowerCase()
  lastFailedChunkUrls.delete(key)
  rejectedChunkUrls.delete(key)
  if (langId === 'zh-TW') {
    for (const sub of ['zh', 'zh-tw-runtime']) {
      lastFailedChunkUrls.delete(sub)
      rejectedChunkUrls.delete(sub)
    }
  }
}

const LOCALE_LOADERS = {
  zh: async (attempt = 0) => {
    const mod = await importLocaleChunk('zh', () => import('../shared/locales/zh.js'), attempt, m => Boolean(m?.ZH))
    return { dict: mod.ZH, hostErrors: mod.HOST_ERRORS, localAgentHostErrors: mod.LOCAL_AGENT_HOST_ERRORS }
  },
  'zh-TW': async (attempt = 0, { isFinalAttempt = false } = {}) => {
    const pack = (dict, hostErrors, localAgentHostErrors, rt) => ({
      dict, hostErrors, localAgentHostErrors, convertDict: rt.convertDict, toTraditional: rt.toTraditional,
    })
    try {
      const m = await importLocaleChunk('zh-tw', () => import('../shared/locales/zh-tw.js'), attempt, x => Boolean(x?.ZH_TW))
      return pack(m.ZH_TW, m.HOST_ERRORS_TW, m.LOCAL_AGENT_HOST_ERRORS_TW, m)
    } catch (err) {
      for (const sub of ['zh', 'zh-tw-runtime']) {
        const failed = findLocaleChunkUrl(err, sub)
        if (failed) lastFailedChunkUrls.set(sub, failed)
      }
      if (!isFinalAttempt || attempt === 0) throw err
      // If a static sub-chunk (`zh` or `zh-tw-runtime`) was negatively cached, busting
      // `zh-tw` alone cannot refresh it; cache-bust both dependency-free leaf chunks instead.
      const zh = loadedPacks.get('zh')
      const [zp, rt] = await Promise.all([
        zh?.dict && zh.hostErrors && zh.localAgentHostErrors ? zh : LOCALE_LOADERS.zh(attempt),
        importLocaleChunk('zh-tw-runtime', () => import('../shared/locales/zh-tw-runtime.js'), attempt, m => Boolean(m?.convertDict && m?.convertHostErrors && m?.toTraditional)),
      ])
      return pack(rt.convertDict(zp.dict), rt.convertHostErrors(zp.hostErrors), rt.convertHostErrors(zp.localAgentHostErrors), rt)
    }
  },
  ja: loadStdLocale('ja', () => import('../shared/locales/ja.js')),
  ko: loadStdLocale('ko', () => import('../shared/locales/ko.js')),
  es: loadStdLocale('es', () => import('../shared/locales/es.js')),
  fr: loadStdLocale('fr', () => import('../shared/locales/fr.js')),
  de: loadStdLocale('de', () => import('../shared/locales/de.js')),
}

const loadedPacks = new Map()
const pendingLoads = new Map()
const activeSyncHooks = new Set()
let zhTwTools = null

/** Test seam: override locale chunk import / retry timing in unit tests. */
export function setLocaleTestHooks(hooks) {
  localeTestHooks = hooks ?? null
  for (const lang of hooks?.resetLangs ?? []) {
    for (const m of [loadedPacks, pendingLoads, localeAttempts]) m.delete(lang)
    clearChunkRetryState(lang)
    for (const tbl of [DICTIONARY, HOST_ERROR_TABLE, LOCAL_AGENT_HOST_ERROR_TABLE, DSH_LOCALE_PACKS]) delete tbl[lang]
  }
}

export function isLocaleLoaded(tag) {
  const lang = resolveLocale(tag)
  return lang === 'en' || loadedPacks.has(lang)
}

export function registerLocalePack(langId, pack) {
  if (!Object.hasOwn(LOCALE_LOADERS, langId) || !pack?.dict) return
  loadedPacks.set(langId, pack)
  localeAttempts.delete(langId)
  clearChunkRetryState(langId)
  DICTIONARY[langId] = pack.dict
  if (pack.hostErrors) HOST_ERROR_TABLE[langId] = pack.hostErrors
  if (pack.localAgentHostErrors) LOCAL_AGENT_HOST_ERROR_TABLE[langId] = pack.localAgentHostErrors
  if (pack.dsh) DSH_LOCALE_PACKS[langId] = pack.dsh
  if (pack.convertDict || pack.toTraditional) {
    zhTwTools = { convertDict: pack.convertDict, toTraditional: pack.toTraditional }
  }
  for (const hook of Array.from(activeSyncHooks)) hook(langId)
}

export function ensureLocale(tag, options = {}) {
  const lang = resolveLocale(tag)
  if (lang === 'en') return Promise.resolve(null)
  if (loadedPacks.has(lang)) return Promise.resolve(loadedPacks.get(lang))
  const inflight = pendingLoads.get(lang)
  if (inflight) return inflight
  const loader = LOCALE_LOADERS[lang]
  if (!loader) return Promise.resolve(null)
  const retries = options.retries ?? localeTestHooks?.retries ?? DEFAULT_LOCALE_RETRIES
  const retryDelayMs = options.retryDelayMs ?? localeTestHooks?.retryDelayMs ?? DEFAULT_LOCALE_RETRY_DELAY_MS
  const promise = (async () => {
    let lastErr
    for (let tries = 0; tries <= retries; tries += 1) {
      const attempt = localeAttempts.get(lang) ?? 0
      try {
        const pack = await loader(attempt, { isFinalAttempt: tries === retries })
        registerLocalePack(lang, pack)
        if (!loadedPacks.has(lang)) {
          lastFailedChunkUrls.delete(lang.toLowerCase())
          throw new Error(`Locale pack "${lang}" did not export a valid dictionary`)
        }
        return loadedPacks.get(lang)
      } catch (err) {
        lastErr = err
        localeAttempts.set(lang, attempt + 1)
        if (tries < retries && retryDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, retryDelayMs * (tries + 1)))
        }
      }
    }
    throw lastErr
  })().finally(() => {
    pendingLoads.delete(lang)
  })
  pendingLoads.set(lang, promise)
  return promise
}

export function loadAllLocales() {
  return Promise.all(Object.keys(LOCALE_LOADERS).map(lang => ensureLocale(lang)))
}

const fill = (text, params) => (params
  ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
  : text)

let service = null
let bound = null

// `locale` is the DSH locale service; without one, copy stays English.
export function installLocale(locale, options = {}) {
  if (!locale || typeof locale.register !== 'function' || typeof locale.bind !== 'function') return () => {}
  const onLoadError = typeof options?.onError === 'function' ? options.onError : null
  service = locale
  bound = locale.bind(NAMESPACE)
  const offs = []
  const pushOff = (fn) => { if (typeof fn === 'function') offs.push(fn) }

  if (typeof locale.addLanguage === 'function') {
    const existing = new Set((locale.getLocale?.()?.locales ?? []).map(item => String(item.id).toLowerCase()))
    for (const def of LANGUAGES) {
      if (!existing.has(def.id.toLowerCase())) {
        try { pushOff(locale.addLanguage(def)) } catch { /* already added */ }
      }
    }
  }

  // DS Bot fills locales that other plugins' namespaces lack. Each supplement is tied to
  // the owner dictionary it was made from, so it leaves when that owner unloads or
  // re-registers. DSH has no lower-priority registration, so an owner's own locale
  // registered while the supplement stands still collides with it.
  const supplements = new Map()
  const supplementKey = (ns, langId) => `${ns}\0${langId.toLowerCase()}`
  const dropSupplement = (key) => {
    const entry = supplements.get(key)
    if (!entry) return
    supplements.delete(key)
    entry.off()
  }
  const supplement = (ns, langId, source, make) => {
    const key = supplementKey(ns, langId)
    if (supplements.has(key) || locale.dicts.get(ns)?.has(langId.toLowerCase())) return
    try {
      const off = locale.register(ns, langId, make())
      if (typeof off === 'function') supplements.set(key, { ns, source, off })
    } catch { /* already registered */ }
  }

  let syncing = false
  let disposed = false
  const registeredLangs = new Set()

  const syncDshNamespaces = () => {
    if (disposed || syncing || !(locale.dicts instanceof Map)) return
    syncing = true
    try {
      for (const [key, entry] of supplements) {
        if (![...(locale.dicts.get(entry.ns)?.values() ?? [])].includes(entry.source)) dropSupplement(key)
      }
      for (const [langId, namespaces] of Object.entries(DSH_LOCALE_PACKS)) {
        for (const [ns, dict] of Object.entries(namespaces ?? {})) {
          const map = locale.dicts.get(ns)
          const source = map?.get('en') ?? map?.get('zh')
          if (source) supplement(ns, langId, source, () => dict)
        }
      }
      if (zhTwTools?.convertDict) {
        for (const [ns, map] of locale.dicts.entries()) {
          const zhDict = map.get('zh')
          if (ns !== NAMESPACE && zhDict) supplement(ns, 'zh-TW', zhDict, () => zhTwTools.convertDict(zhDict))
        }
      }
    } finally {
      syncing = false
    }
  }

  const syncPack = (langId) => {
    if (disposed) return
    syncDshNamespaces()
    const pack = loadedPacks.get(langId)
    if (pack?.dict && !registeredLangs.has(langId)) {
      registeredLangs.add(langId)
      pushOff(locale.register(NAMESPACE, langId, pack.dict))
    }
  }

  const ensureActive = () => {
    if (disposed) return
    const lang = resolveLocale(locale.getLocale?.()?.active)
    if (lang !== 'en' && !loadedPacks.has(lang)) {
      void ensureLocale(lang).catch((err) => {
        console.error(`ds-bot: failed to load locale "${lang}"`, err)
        onLoadError?.(lang, err)
      })
    }
  }

  for (const langId of loadedPacks.keys()) syncPack(langId)
  syncDshNamespaces()
  activeSyncHooks.add(syncPack)
  offs.push(() => { activeSyncHooks.delete(syncPack) })

  if (typeof locale.subscribe === 'function') {
    pushOff(locale.subscribe(() => {
      syncDshNamespaces()
      ensureActive()
    }))
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onFocus = () => { ensureActive() }
    window.addEventListener('focus', onFocus)
    offs.push(() => { window.removeEventListener('focus', onFocus) })
  }
  offs.push(() => {
    for (const key of supplements.keys()) dropSupplement(key)
  })

  const hasExplicitZhTw = (text) => Object.entries(text).some(
    ([k, v]) => matchSupportedLocale(k) === 'zh-TW' && typeof v === 'string' && v.trim() !== '',
  )
  const origResolveText = typeof locale.resolveText === 'function' ? locale.resolveText.bind(locale) : null
  if (origResolveText) {
    locale.resolveText = (text) => {
      const resolved = origResolveText(text)
      if (
        resolveLocale(language()) === 'zh-TW'
        && typeof text === 'object'
        && text !== null
        && !hasExplicitZhTw(text)
        && typeof resolved === 'string'
        && /[\u4e00-\u9fff]/.test(resolved)
        && zhTwTools?.toTraditional
      ) {
        return zhTwTools.toTraditional(resolved)
      }
      return resolved
    }
    offs.push(() => { locale.resolveText = origResolveText })
  }

  ensureActive()

  return () => {
    disposed = true
    if (service === locale) { service = null; bound = null }
    for (let i = offs.length - 1; i >= 0; i--) offs[i]()
  }
}

export function t(key, params) {
  return bound ? bound(key, params) : fill(key, params)
}

// The host owns built-in preset copy, including languages DS Bot does not translate.
export function presetText(key) {
  const value = service?.bind('settings.agentPreset')(key)
  return typeof value === 'string' && value !== key ? value : undefined
}

// A message from the host, in the interface language.
export function hostText(message) {
  const normalized = message === 'session observation was aborted'
    ? 'Reading session history timed out. Try again.'
    : message
  const lang = resolveLocale(language())
  if (typeof normalized !== 'string' || normalized === '' || lang === 'en') return normalized
  const dict = loadedPacks.get(lang)?.dict
  if (dict && Object.hasOwn(dict, normalized)) return t(normalized)
  const trimmed = normalized.trim()
  if (dict && trimmed !== normalized && Object.hasOwn(dict, trimmed)) return t(trimmed)
  for (const [pattern, template] of HOST_ERROR_TABLE[lang] ?? []) {
    if (pattern.test(trimmed)) return trimmed.replace(pattern, template)
  }
  return normalized
}

// Normalizes only the seam where a localized template appends a sentence period
// (`.` before whitespace/end, or `。`) right after a captured detail that already
// ends in `.` or `。`, leaving punctuation inside verbatim stderr/provider text untouched.
function applyLocalAgentTemplate(message, pattern, template) {
  return message.replace(pattern, (...args) => {
    const captures = args.slice(1, -2)
    return template.replace(/\$(\d+)(\.(?=\s|$)|。)?/g, (_match, idx, seam) => {
      const value = captures[Number(idx) - 1] ?? ''
      if (!seam) return value
      return `${value.replace(/[.。]+$/, '')}${seam}`
    })
  })
}

// Local-agent host failure messages match only dedicated local-agent rules, never static UI
// labels or generic form-validation HOST_ERRORS (e.g. "… is required"); unmatched text stays raw.
export function localAgentHostText(message) {
  if (typeof message !== 'string' || message === '') return message
  const lang = resolveLocale(language())
  if (lang === 'en') return message
  const trimmed = message.trim()
  for (const [pattern, template] of LOCAL_AGENT_HOST_ERROR_TABLE[lang] ?? []) {
    if (pattern.test(trimmed)) return applyLocalAgentTemplate(trimmed, pattern, template)
  }
  return message
}

// The active DSH language tag, for dates and times.
export function language() {
  const active = service?.getLocale?.().active
  return typeof active === 'string' ? active : 'en'
}

// Monotonic token covering both active language changes and async locale pack loads
// so memoized row components invalidate cleanly when interface copy updates.
export function localeKey() {
  const active = language()
  const rev = service?.getSnapshot?.()?.revision ?? 0
  return `${active}:${rev}:${loadedPacks.size}`
}

// Simplified wording that has no dictionary entry, in the script the reader chose.
export const inReaderScript = (text, active = language()) => (resolveLocale(active) === 'zh-TW' && zhTwTools?.toTraditional ? zhTwTools.toTraditional(text) : text)

export const dateLocale = () => LOCALE_CATALOG.find(entry => entry.id === resolveLocale(language()))?.dateLocale ?? 'en-US'

// MarkdownText re-parses when `labels` changes identity, and a streaming message starts
// over, so one object serves until the language changes the text.
let labels = null
export function mdLabels() {
  const [copyLabel, copiedLabel, footnotes] = [t('Copy'), t('Copied'), t('Footnotes')]
  if (labels?.code.copyLabel !== copyLabel || labels.code.copiedLabel !== copiedLabel || labels.footnotes !== footnotes) {
    labels = { code: { copyLabel, copiedLabel }, footnotes }
  }
  return labels
}
