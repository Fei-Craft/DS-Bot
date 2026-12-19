// Shared 8-locale registry used across desktop (`app/ui/src/locale.js`),
// core plugin (`ds-bot/src/client/i18n.js`), mobile (`mobile/App.tsx`,
// `mobile/src/ui/i18n.ts`), and browser remote.
//
// Native labels stay in each language's own script so users can always find theirs.

/** @typedef {'en' | 'zh' | 'zh-TW' | 'ja' | 'ko' | 'es' | 'fr' | 'de'} LocaleId */
/** @typedef {'system' | LocaleId} MobileLangPref */
/** @typedef {'auto' | LocaleId} DesktopLangPref */

/**
 * @type {readonly { id: LocaleId, label: string, fallback?: LocaleId, dateLocale: string }[]}
 */
export const LOCALE_CATALOG = Object.freeze([
  Object.freeze({ id: 'en', label: 'English', dateLocale: 'en-US' }),
  Object.freeze({ id: 'zh', label: '简体中文', fallback: 'en', dateLocale: 'zh-CN' }),
  Object.freeze({ id: 'zh-TW', label: '繁體中文', fallback: 'zh', dateLocale: 'zh-TW' }),
  Object.freeze({ id: 'ja', label: '日本語', fallback: 'en', dateLocale: 'ja-JP' }),
  Object.freeze({ id: 'ko', label: '한국어', fallback: 'en', dateLocale: 'ko-KR' }),
  Object.freeze({ id: 'es', label: 'Español', fallback: 'en', dateLocale: 'es-ES' }),
  Object.freeze({ id: 'fr', label: 'Français', fallback: 'en', dateLocale: 'fr-FR' }),
  Object.freeze({ id: 'de', label: 'Deutsch', fallback: 'en', dateLocale: 'de-DE' }),
])

/** @type {readonly LocaleId[]} */
export const SUPPORTED_LOCALES = Object.freeze(LOCALE_CATALOG.map(entry => entry.id))

/** @type {readonly Exclude<LocaleId, 'en'>[]} */
export const NON_ENGLISH_LOCALES = Object.freeze(
  LOCALE_CATALOG.filter(entry => entry.id !== 'en').map(entry => entry.id),
)

/** @type {Readonly<Record<LocaleId, string>>} */
export const LOCALE_LABELS = Object.freeze(
  Object.fromEntries(LOCALE_CATALOG.map(entry => [entry.id, entry.label])),
)

/** @type {Readonly<Record<LocaleId, string>>} */
export const DATE_LOCALES = Object.freeze(
  Object.fromEntries(LOCALE_CATALOG.map(entry => [entry.id, entry.dateLocale])),
)

/**
 * Desktop settings language options (`[id, nativeLabel | null]`).
 * @type {readonly (readonly [DesktopLangPref, string | null])[]}
 */
export const DESKTOP_LANGUAGE_OPTIONS = Object.freeze([
  Object.freeze(['auto', null]),
  ...LOCALE_CATALOG.map(entry => Object.freeze([entry.id, entry.label])),
])

/**
 * Mobile & browser remote settings language options (`{ id, label }`).
 * @type {readonly { id: MobileLangPref, label: string | null }[]}
 */
export const MOBILE_LANGUAGE_OPTIONS = Object.freeze([
  Object.freeze({ id: 'system', label: null }),
  ...LOCALE_CATALOG.map(entry => Object.freeze({ id: entry.id, label: entry.label })),
])

const SUPPORTED_SET = new Set(SUPPORTED_LOCALES)
const PRIMARY_SET = new Set(['en', 'ja', 'ko', 'es', 'fr', 'de'])

/**
 * Matches a BCP-47 / POSIX language tag to one of the 8 supported locale IDs, or null.
 * Routes `zh-TW`, `zh-HK`, `zh-MO`, and `zh-Hant*` to `zh-TW` separately from `zh`.
 * @param {unknown} tag
 * @returns {LocaleId | null}
 */
export function matchSupportedLocale(tag) {
  const lower = String(tag ?? '').trim().replaceAll('_', '-').toLowerCase()
  if (lower === '') return null
  if (
    lower === 'zh-tw'
    || lower === 'zh-hk'
    || lower === 'zh-mo'
    || lower.startsWith('zh-hant')
    || lower.startsWith('zh-tw-')
    || lower.startsWith('zh-hk-')
    || lower.startsWith('zh-mo-')
  ) {
    return 'zh-TW'
  }
  if (lower === 'zh' || lower.startsWith('zh-')) return 'zh'
  const primary = lower.split('-')[0]
  return PRIMARY_SET.has(primary) ? /** @type {LocaleId} */ (primary) : null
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
  return typeof value === 'string' && SUPPORTED_SET.has(/** @type {LocaleId} */ (value))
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
