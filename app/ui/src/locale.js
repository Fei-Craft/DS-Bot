// Reactive locale service for the desktop app's own interface, matching DSH's locale
// contract (`getLocale`, `register`, `bind`) while adding user language selection and
// persistence in `localStorage`. Kept free of React imports so non-React modules and
// host-side tests (`ds-bot/test/frontend-audit-regressions.test.js`) can import it directly.

import { STORAGE } from '../../../ds-bot/src/client/storage.js'
import { DESKTOP_LANGUAGE_OPTIONS, isSupportedLocale, resolveLocale } from '../../../ds-bot/src/shared/locales.js'
export { pickPreferredLanguageTag } from '../../src/locale-match.mjs'

export { resolveLocale }

const fill = (text, params) => (params
  ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
  : text)

export const LANGUAGE_STORAGE_KEY = STORAGE.language

// Native labels stay in each language's own script so a user can always find theirs.
export const LANGUAGE_OPTIONS = DESKTOP_LANGUAGE_OPTIONS

const isValidPreference = (value) => value === 'auto' || isSupportedLocale(value)

function readStoredPreference(storage) {
  try {
    const raw = storage?.getItem?.(LANGUAGE_STORAGE_KEY)
    return isValidPreference(raw) ? raw : 'auto'
  } catch {
    return 'auto'
  }
}

function writeStoredPreference(storage, pref) {
  try {
    if (pref === 'auto') storage?.removeItem?.(LANGUAGE_STORAGE_KEY)
    else storage?.setItem?.(LANGUAGE_STORAGE_KEY, pref)
  } catch { /* private or unavailable storage */ }
}

export function createLocale(tag, options = {}) {
  const storage = options.storage !== undefined ? options.storage : globalThis.localStorage
  const target = options.target !== undefined
    ? options.target
    : (typeof globalThis.window !== 'undefined' ? globalThis.window : null)
  const getSystemTag = typeof options.getSystemTag === 'function'
    ? options.getSystemTag
    : () => (typeof globalThis.navigator?.language === 'string' && globalThis.navigator.language !== ''
      ? globalThis.navigator.language
      : tag)
  const refreshSystemTag = typeof options.refreshSystemTag === 'function' ? options.refreshSystemTag : null
  let systemActive = resolveLocale(tag)
  let preference = readStoredPreference(storage)
  let active = preference === 'auto' ? systemActive : resolveLocale(preference)
  // Keep rendering in the previous loaded language while a newly chosen locale's
  // dictionary chunk is still fetching, avoiding a mid-session flash to English.
  let displayActive = active
  let revision = 0
  let refreshSeq = 0
  const dictionaries = new Map()
  // Nested map (`namespace -> Map<lowercaseLang, dict>`) matching DSH's locale contract
  // so `ds-bot/src/client/i18n.js` can supplement `ja`/`ko`/`es`/`fr`/`de`/`zh-TW` packs.
  const dicts = new Map()
  const listeners = new Set()

  let requiresDsBotDict = false
  const hasDictionaryFor = (lang) => {
    const lower = String(lang ?? '').toLowerCase()
    const dsBotDicts = dicts.get('ds-bot')
    if (requiresDsBotDict || (dsBotDicts && dsBotDicts.size > 0)) {
      return Boolean(dsBotDicts?.has(lower))
    }
    for (const nsMap of dicts.values()) {
      if (nsMap.has(lower)) return true
    }
    return false
  }

  const syncDocumentLang = () => {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = displayActive
    }
  }

  const notify = () => {
    for (const listener of Array.from(listeners)) {
      try { listener({ active, preference }) } catch { /* listener error isolated */ }
    }
  }

  const applySystemTag = (rawTag) => {
    const nextSystem = resolveLocale(rawTag)
    if (nextSystem === systemActive) return
    systemActive = nextSystem
    if (preference !== 'auto' || systemActive === active) return
    active = systemActive
    if (active === 'en' || hasDictionaryFor(active)) {
      displayActive = active
    }
    revision += 1
    syncDocumentLang()
    notify()
  }

  const querySystemTag = () => {
    if (!refreshSystemTag) return
    const seq = ++refreshSeq
    void Promise.resolve(refreshSystemTag()).then((next) => {
      if (seq !== refreshSeq) return
      if (typeof next === 'string' && next.trim() !== '') applySystemTag(next)
    }).catch(() => {})
  }

  const onLanguageChange = () => {
    applySystemTag(getSystemTag())
    querySystemTag()
  }

  if (typeof target?.addEventListener === 'function') {
    target.addEventListener('languagechange', onLanguageChange)
  }

  const lookup = (namespace, key, params) => {
    const nsMap = dicts.get(namespace)
    const lower = displayActive.toLowerCase()
    const activeDict = nsMap?.get(lower) ?? dictionaries.get(`${namespace}:${displayActive}`)
    if (activeDict && Object.hasOwn(activeDict, key)) return fill(activeDict[key], params)
    if (namespace !== 'ds-bot') {
      const baseLang = lower.includes('-') ? lower.split('-')[0] : ''
      if (baseLang) {
        const baseDict = nsMap?.get(baseLang) ?? dictionaries.get(`${namespace}:${baseLang}`)
        if (baseDict && Object.hasOwn(baseDict, key)) return fill(baseDict[key], params)
      }
      const enDict = nsMap?.get('en') ?? dictionaries.get(`${namespace}:en`)
      if (enDict && Object.hasOwn(enDict, key)) return fill(enDict[key], params)
    }
    return fill(key, params)
  }

  return {
    dicts,
    getLocale: () => ({ active, preference }),
    getSnapshot: () => ({ active, preference, revision }),
    syncSystemTag(nextTag) {
      applySystemTag(nextTag !== undefined ? nextTag : getSystemTag())
      return { active, preference }
    },
    setLocale(nextPreference) {
      const clean = isValidPreference(nextPreference) ? nextPreference : 'auto'
      if (clean === 'auto') systemActive = resolveLocale(getSystemTag())
      const nextActive = clean === 'auto' ? systemActive : resolveLocale(clean)
      const changed = clean !== preference || nextActive !== active
      if (changed) {
        preference = clean
        active = nextActive
        if (nextActive === 'en' || hasDictionaryFor(nextActive)) {
          displayActive = nextActive
        }
        revision += 1
        writeStoredPreference(storage, preference)
        syncDocumentLang()
        notify()
      }
      if (clean === 'auto') querySystemTag()
      return { active, preference }
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    register(namespace, languageOrBundle, dictionary) {
      const entries = typeof languageOrBundle === 'object' && languageOrBundle !== null && dictionary === undefined
        ? Object.entries(languageOrBundle).filter(([, dict]) => dict && typeof dict === 'object')
        : [[languageOrBundle, dictionary]]
      if (namespace === 'ds-bot') requiresDsBotDict = true
      const added = []
      let changed = false
      for (const [lang, dict] of entries) {
        const key = `${namespace}:${lang}`
        const langLower = String(lang).toLowerCase()
        const prev = dictionaries.get(key)
        dictionaries.set(key, dict)
        let nsMap = dicts.get(namespace)
        if (!nsMap) {
          nsMap = new Map()
          dicts.set(namespace, nsMap)
        }
        nsMap.set(langLower, dict)
        const activeMatch = resolveLocale(lang) === active && (prev !== dict || displayActive !== active)
        if (activeMatch && (namespace === 'ds-bot' || active === 'en' || hasDictionaryFor(active))) {
          displayActive = active
        }
        added.push({ key, langLower, dict, nsMap })
        if (activeMatch || (prev !== dict && namespace !== 'ds-bot' && (langLower === 'en' || langLower === 'zh'))) {
          changed = true
        }
      }
      if (changed) {
        revision += 1
        syncDocumentLang()
        notify()
      }
      return () => {
        for (const { key, langLower, dict, nsMap } of added) {
          dictionaries.delete(key)
          if (nsMap.get(langLower) === dict) {
            nsMap.delete(langLower)
            if (nsMap.size === 0 && dicts.get(namespace) === nsMap) dicts.delete(namespace)
          }
        }
      }
    },
    bind: (namespace) => {
      if (namespace === 'ds-bot') requiresDsBotDict = true
      return (key, params) => lookup(namespace, key, params)
    },
    t(namespace, key, params) {
      return lookup(namespace, key, params)
    },
    dispose() {
      refreshSeq += 1
      if (typeof target?.removeEventListener === 'function') {
        target.removeEventListener('languagechange', onLanguageChange)
      }
    },
  }
}

let appLocaleService = null

export function setAppLocaleService(service) {
  appLocaleService = service
}

export function getAppLocale() {
  return appLocaleService
}
