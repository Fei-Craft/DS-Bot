// Pure UI locale matching helpers shared between the Electron main process (app/src/main.mjs)
// and the desktop renderer (app/ui/src/locale.js). Lives under app/src/ so electron-builder
// ships it inside packaged desktop builds.

const ZH_HANT_RE = /^zh-(?:hant(?:-|$)|tw(?:-|$)|hk(?:-|$)|mo(?:-|$))/
const PRIMARY_RE = /^(?:en|ja|ko|es|fr|de)(?:-|$)/

export function matchSupportedLocale(tag) {
  const lower = String(tag ?? '').trim().split(/[.@]/, 1)[0].replaceAll('_', '-').toLowerCase()
  if (lower === '') return null
  if (ZH_HANT_RE.test(lower)) return 'zh-TW'
  if (lower === 'zh' || lower.startsWith('zh-')) return 'zh'
  const match = PRIMARY_RE.exec(lower)
  return match ? match[0].slice(0, 2) : null
}

export function resolveLocale(tag) {
  return matchSupportedLocale(tag) ?? 'en'
}

/** Picks the first OS preferred language tag that maps to a supported UI locale. */
export function pickPreferredLanguageTag(tags, fallback = '') {
  if (Array.isArray(tags)) {
    for (const raw of tags) {
      if (typeof raw !== 'string') continue
      const clean = raw.trim()
      if (clean !== '' && matchSupportedLocale(clean) !== null) return clean
    }
    const first = tags.find(raw => typeof raw === 'string' && raw.trim() !== '')
    if (first !== undefined) return first.trim()
  }
  return typeof fallback === 'string' ? fallback.trim() : ''
}
