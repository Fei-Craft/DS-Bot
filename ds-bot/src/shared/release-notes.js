// Pure offline release-notes utilities shared across host, desktop UI, plugin client, and mobile.
import { RELEASE_NOTES } from './release-notes-generated.js'
import { safeHttpsUrl, SPONSOR_PROVIDER_ID } from './release-notes-url.js'
import { cleanSemver, compareSemver, isNewerRelease, parseSemver } from './semver.js'

export { cleanSemver, compareSemver, isNewerRelease, parseSemver, RELEASE_NOTES, safeHttpsUrl, SPONSOR_PROVIDER_ID }

/**
 * @typedef {{ title: string, body: string, provider?: string, url?: string, ctaLabel?: string, setupLabel?: string }} ReleaseSponsorNote
 * @typedef {{ intro?: string, items: string[], outro?: string, sponsor?: ReleaseSponsorNote } | string[]} ReleaseLocaleNotes
 * @typedef {{ version: string, date?: string, notes: Record<string, ReleaseLocaleNotes | undefined> }} ReleaseNotesEntry
 */

function normalizeSponsorValue(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const title = typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title.trim() : undefined
  const body = typeof raw.body === 'string' && raw.body.trim() !== '' ? raw.body.trim() : undefined
  if (!title || !body) return undefined
  const provider = typeof raw.provider === 'string' && SPONSOR_PROVIDER_ID.test(raw.provider.trim())
    ? raw.provider.trim()
    : undefined
  const url = safeHttpsUrl(raw.url)
  const ctaLabel = typeof raw.ctaLabel === 'string' && raw.ctaLabel.trim() !== '' ? raw.ctaLabel.trim() : undefined
  const setupLabel = typeof raw.setupLabel === 'string' && raw.setupLabel.trim() !== '' ? raw.setupLabel.trim() : undefined
  return {
    title,
    body,
    ...(provider ? { provider } : {}),
    ...(url ? { url } : {}),
    ...(ctaLabel ? { ctaLabel } : {}),
    ...(setupLabel ? { setupLabel } : {}),
  }
}

/**
 * Look up one release entry by normalized SemVer.
 * Exact matches always win; prerelease builds (e.g. `0.4.10-alpha.4`) fall back to their
 * base release entry (`0.4.10`) when no prerelease-specific entry is authored.
 * @param {string | null | undefined} version
 * @param {ReadonlyArray<ReleaseNotesEntry>} [releases]
 * @returns {ReleaseNotesEntry | null}
 */
export function getReleaseEntry(version, releases = RELEASE_NOTES) {
  const parsed = parseSemver(version)
  if (parsed === null || !Array.isArray(releases)) return null
  const exact = releases.find(entry => cleanSemver(entry?.version) === parsed.clean)
  if (exact) return exact
  if (parsed.pre !== null) {
    const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`
    return releases.find(entry => cleanSemver(entry?.version) === base) ?? null
  }
  return null
}

/**
 * Determine whether the current release should be shown automatically after an upgrade.
 * - Unknown current version -> []
 * - Existing install upgrading from before lastSeenVersion existed (`lastSeenVersion == null`),
 *   or upgrading from any older version (`lastSeenVersion < current`):
 *   return `[current]` when the current release has bundled notes (never pile older versions).
 * - Consecutive prereleases of the same release cycle that both fall back to the same base
 *   entry (e.g. `0.4.10-alpha.4` -> `0.4.10-alpha.5` both reading `0.4.10`) do not re-pop the
 *   identical dialog automatically; an exact prerelease entry or final stable promotion still shows.
 * - Same version, build-metadata-only change, or downgrade (`lastSeenVersion >= current`): [].
 * @param {{ current?: string | null, lastSeenVersion?: string | null, releases?: ReadonlyArray<ReleaseNotesEntry> }} [options]
 * @returns {string[]}
 */
export function pendingReleaseVersions({ current, lastSeenVersion = null, releases = RELEASE_NOTES } = {}) {
  const curParsed = parseSemver(current)
  if (curParsed === null || !Array.isArray(releases) || releases.length === 0) return []
  const cur = curParsed.clean
  const seen = lastSeenVersion === null || lastSeenVersion === undefined || lastSeenVersion === ''
    ? null
    : cleanSemver(lastSeenVersion)

  if (seen !== null && compareSemver(cur, seen) <= 0) return []

  const match = getReleaseEntry(cur, releases)
  if (!match) return []

  if (seen !== null && curParsed.pre !== null && cleanSemver(match.version) !== cur) {
    const seenMatch = getReleaseEntry(seen, releases)
    if (seenMatch !== null && cleanSemver(seenMatch.version) === cleanSemver(match.version)) {
      return []
    }
  }

  return [cur]
}

function normalizeNoteValue(value) {
  if (Array.isArray(value)) {
    const items = value.filter(item => typeof item === 'string' && item.trim() !== '')
    return items.length > 0 ? { items } : null
  }
  if (value !== null && typeof value === 'object' && Array.isArray(value.items)) {
    const items = value.items.filter(item => typeof item === 'string' && item.trim() !== '')
    if (items.length === 0) return null
    const intro = typeof value.intro === 'string' && value.intro.trim() !== '' ? value.intro.trim() : undefined
    const outro = typeof value.outro === 'string' && value.outro.trim() !== '' ? value.outro.trim() : undefined
    const sponsor = normalizeSponsorValue(value.sponsor)
    return {
      ...(intro ? { intro } : {}),
      items,
      ...(outro ? { outro } : {}),
      ...(sponsor ? { sponsor } : {}),
    }
  }
  return null
}

/**
 * Pick localized release notes with deterministic fallback:
 * - `zh-TW` / `zh-HK` / `zh-MO` / `zh-Hant` -> `zh-TW` -> `zh` -> `en`
 * - `zh` / `zh-CN` / `zh-Hans` -> `zh` -> `en`
 * - Other locales -> exact -> base language -> `en` -> first available locale
 */
export function selectReleaseNotes(entry, locale = 'en') {
  const notes = entry?.notes
  if (notes === null || typeof notes !== 'object') return null

  const byLower = new Map()
  for (const [key, val] of Object.entries(notes)) {
    const normalized = normalizeNoteValue(val)
    if (normalized !== null) byLower.set(key.toLowerCase(), { locale: key, ...normalized })
  }
  if (byLower.size === 0) return null

  const raw = String(locale ?? 'en').trim().toLowerCase().replace(/_/gu, '-')
  const candidates = []
  if (raw === 'zh-tw' || raw === 'zh-hk' || raw === 'zh-mo' || raw === 'zh-hant' || raw.startsWith('zh-hant-')) {
    candidates.push('zh-tw', 'zh', 'en')
  } else if (raw === 'zh' || raw === 'zh-cn' || raw === 'zh-sg' || raw === 'zh-hans' || raw.startsWith('zh-hans-')) {
    candidates.push('zh', 'en')
  } else {
    if (raw) candidates.push(raw)
    const base = raw.split('-')[0]
    if (base && base !== raw) candidates.push(base)
    candidates.push('en')
  }

  for (const candidate of candidates) {
    const hit = byLower.get(candidate)
    if (hit !== undefined) {
      return {
        ...hit,
        exact: candidate === raw || (candidate === 'zh' && (raw === 'zh' || raw === 'zh-cn' || raw === 'zh-hans')),
      }
    }
  }
  const first = byLower.values().next().value
  return first ? { ...first, exact: false } : null
}
