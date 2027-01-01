// Shared 8-locale registry used across desktop (`app/ui/src/locale.js`),
// core plugin (`ds-bot/src/client/i18n.js`), mobile (`mobile/App.tsx`,
// `mobile/src/ui/i18n.ts`), and browser remote.
//
// Native labels stay in each language's own script so users can always find theirs.

/** @typedef {'en' | 'zh' | 'zh-TW' | 'ja' | 'ko' | 'es' | 'fr' | 'de'} LocaleId */
/** @typedef {'system' | LocaleId} MobileLangPref */
/** @typedef {'auto' | LocaleId} DesktopLangPref */

const freeze = Object.freeze

const CATALOG_ROWS = [
  ['en', 'English', 'en-US'],
  ['zh', '简体中文', 'zh-CN', 'en'],
  ['zh-TW', '繁體中文', 'zh-TW', 'zh'],
  ['ja', '日本語', 'ja-JP', 'en'],
  ['ko', '한국어', 'ko-KR', 'en'],
  ['es', 'Español', 'es-ES', 'en'],
  ['fr', 'Français', 'fr-FR', 'en'],
  ['de', 'Deutsch', 'de-DE', 'en'],
]

/**
 * @type {readonly { id: LocaleId, label: string, fallback?: LocaleId, dateLocale: string }[]}
 */
export const LOCALE_CATALOG = /* @__PURE__ */ (() => freeze(
  CATALOG_ROWS.map(([id, label, dateLocale, fallback]) => freeze(
    fallback ? { id, label, fallback, dateLocale } : { id, label, dateLocale },
  )),
))()

/** @type {readonly LocaleId[]} */
export const SUPPORTED_LOCALES = /* @__PURE__ */ (() => freeze(LOCALE_CATALOG.map(entry => entry.id)))()

/** @type {readonly Exclude<LocaleId, 'en'>[]} */
export const NON_ENGLISH_LOCALES = /* @__PURE__ */ (() => freeze(
  LOCALE_CATALOG.filter(entry => entry.id !== 'en').map(entry => entry.id),
))()

/** @type {Readonly<Record<LocaleId, string>>} */
export const LOCALE_LABELS = /* @__PURE__ */ (() => freeze(
  Object.fromEntries(LOCALE_CATALOG.map(entry => [entry.id, entry.label])),
))()

/** @type {Readonly<Record<LocaleId, string>>} */
export const DATE_LOCALES = /* @__PURE__ */ (() => freeze(
  Object.fromEntries(LOCALE_CATALOG.map(entry => [entry.id, entry.dateLocale])),
))()

/**
 * Desktop settings language options (`[id, nativeLabel | null]`).
 * @type {readonly (readonly [DesktopLangPref, string | null])[]}
 */
export const DESKTOP_LANGUAGE_OPTIONS = /* @__PURE__ */ (() => freeze([
  freeze(['auto', null]),
  ...LOCALE_CATALOG.map(entry => freeze([entry.id, entry.label])),
]))()

/**
 * Mobile & browser remote settings language options (`{ id, label }`).
 * @type {readonly { id: MobileLangPref, label: string | null }[]}
 */
export const MOBILE_LANGUAGE_OPTIONS = /* @__PURE__ */ (() => freeze([
  freeze({ id: 'system', label: null }),
  ...LOCALE_CATALOG.map(entry => freeze({ id: entry.id, label: entry.label })),
]))()

const ZH_HANT_RE = /^zh-(?:hant(?:-|$)|tw(?:-|$)|hk(?:-|$)|mo(?:-|$))/
const PRIMARY_RE = /^(?:en|ja|ko|es|fr|de)(?:-|$)/

/**
 * Matches a BCP-47 / POSIX language tag to one of the 8 supported locale IDs, or null.
 * Routes `zh-TW`, `zh-HK`, `zh-MO`, and `zh-Hant*` to `zh-TW` separately from `zh`.
 * @param {unknown} tag
 * @returns {LocaleId | null}
 */
export function matchSupportedLocale(tag) {
  const lower = String(tag ?? '').trim().split(/[.@]/, 1)[0].replaceAll('_', '-').toLowerCase()
  if (!lower) return null
  if (ZH_HANT_RE.test(lower)) return 'zh-TW'
  if (lower === 'zh' || lower.startsWith('zh-')) return 'zh'
  const match = PRIMARY_RE.exec(lower)
  return match ? /** @type {LocaleId} */ (match[0].slice(0, 2)) : null
}

/**
 * Resolves any language tag to a supported locale ID, falling back to `'en'`.
 * @param {unknown} tag
 * @returns {LocaleId}
 */
export function resolveLocale(tag) {
  return matchSupportedLocale(tag) ?? 'en'
}

/**
 * Type guard for one of the 8 canonical locale IDs.
 * @param {unknown} value
 * @returns {value is LocaleId}
 */
export function isSupportedLocale(value) {
  return typeof value === 'string' && LOCALE_CATALOG.some(entry => entry.id === value)
}

/**
 * Normalizes a persisted mobile/browser-remote language preference without clamping
 * non-Chinese/English locales back to `'system'`.
 * @param {unknown} value
 * @returns {MobileLangPref}
 */
export function normalizeMobileLangPref(value) {
  if (value === 'system' || value === 'auto') return 'system'
  if (isSupportedLocale(value)) return value
  return 'system'
}
