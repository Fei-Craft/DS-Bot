// Pure SemVer parsing, update-channel eligibility, rollback, and release-notes helpers
// shared between `app/src/updates.mjs` and `app/src/updater-channel-provider.mjs`.

import { release as osRelease } from 'node:os'

const NAMED_ENTITIES = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  amp: '&',
}

function decodeEntities(text) {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|nbsp|amp));/giu, (match, hex, dec, named) => {
    if (named) return NAMED_ENTITIES[named.toLowerCase()] ?? match
    const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10)
    return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
      ? String.fromCodePoint(cp)
      : match
  })
}

const CJK_RE = /[\u3400-\u9fff]/u
const CJK_GLOBAL_RE = /[\u3400-\u9fff]/gu
const LATIN_GLOBAL_RE = /[A-Za-z]/gu
const EXPLICIT_EN_HEADING_RE = /^(?:[^\p{L}\p{N}]*\s*)?(?:release\s+highlights|highlights|alpha\s+preview\s+notes|what['’]s\s+new|added|fixed|improved|changed|changes\s+since|developer\s+&|contributors)\b/iu
const BUILD_META_LINE_RE = /^(?:Version|Source commit|Base stable|Android APK|\u7248\u672c|\u6e90\u63d0\u4ea4|\u57fa\u51c6\u7a33\u5b9a\u7248|\u57fa\u51c6\u7a33\u5b9a)\s*[:\uff1a]/iu

function cleanNoteLine(raw) {
  let text = String(raw ?? '').trim()
  if (text === '') return ''
  text = text.replace(/\[([^\]]+)\]\((?:[^()\\]|\\.)*\)/gu, '$1')
  text = text.replace(/\*\*([^*]+)\*\*/gu, '$1')
  text = text.replace(/__([^_]+)__/gu, '$1')
  text = text.replace(/`([^`]+)`/gu, '$1')
  while (/\s*(?:\((?:[^()]*?(?:#\d+|@\w+|reverts?\b)[^()]*)\)|（(?:[^（）]*?(?:#\d+|@\w+|reverts?\b)[^（）]*)）)\s*$/iu.test(text)) {
    text = text.replace(/\s*(?:\((?:[^()]*?(?:#\d+|@\w+|reverts?\b)[^()]*)\)|（(?:[^（）]*?(?:#\d+|@\w+|reverts?\b)[^（）]*)）)\s*$/iu, '')
  }
  return text.replace(/\s+/gu, ' ').replace(/[;,\s]+$/u, '').trim()
}

export function resolveNotesLocale(locale) {
  if (typeof locale === 'function') {
    try {
      const value = locale()
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
    } catch {
      return undefined
    }
  }
  return typeof locale === 'string' && locale.trim() !== '' ? locale.trim() : undefined
}

function detectTextLang(text) {
  const cjkCount = text.match(CJK_GLOBAL_RE)?.length ?? 0
  if (cjkCount === 0) return 'en'
  const latinCount = text.match(LATIN_GLOBAL_RE)?.length ?? 0
  if (latinCount === 0) return 'zh'
  // Chinese carries ~3-4x information density per character compared to Latin letters,
  // so English bullets quoting a short CJK UI label (e.g. `Fixed 「关于」 button`) stay 'en'.
  return cjkCount * 3 >= latinCount ? 'zh' : 'en'
}

const VERSION_ONLY_HEADING_RE = /^\[?v?\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?\]?(?:\s*(?:\([^)]*\)|[-–—]\s*\d{4}-\d{2}-\d{2}))?$/iu

function detectHeadingLang(headingText) {
  const hasZh = CJK_RE.test(headingText)
  if (hasZh && headingText.includes('/')) return null
  if (hasZh) return 'zh'
  if (VERSION_ONLY_HEADING_RE.test(headingText)) return null
  if (/[A-Za-z]/u.test(headingText)) return 'en'
  return undefined
}

function pickItemsForLocale(items, locale) {
  if (items.length === 0) return []
  const resolved = resolveNotesLocale(locale)
  if (!resolved) return items.map(item => item.text)
  const wantsZh = /^zh(?:-|$)/iu.test(resolved)
  const matched = wantsZh
    ? items.filter(item => item.lang === 'zh')
    : items.filter(item => item.lang !== 'zh')
  const selected = matched.length > 0 ? matched : items
  return selected.map(item => item.text)
}

/**
 * Extract a short plain-text highlight summary from GitHub release body Markdown or
 * electron-updater `releaseNotes` (string or `{ version, note }[]`), stripping the
 * `<!-- downloads -->` block, download tables, collapsible `<details>` sections,
 * channel callouts, bare Alpha build metadata, HTML tags, and PR/issue citations.
 * When `locale` is provided, prefers items matching the user's language (Chinese vs
 * non-Chinese) and falls back cleanly when the release notes are single-language.
 */
export function summarizeReleaseNotes(raw, { maxItems = 4, maxChars = 280, locale } = {}) {
  let text = ''
  if (typeof raw === 'string') {
    text = raw
  } else if (Array.isArray(raw)) {
    text = raw
      .map(entry => (typeof entry === 'string' ? entry : typeof entry?.note === 'string' ? entry.note : ''))
      .filter(Boolean)
      .join('\n')
  }
  if (text.trim() === '') return ''
  // Strip generated download table blocks first.
  text = text.replace(/<!--\s*downloads\s*-->[\s\S]*?<!--\s*\/downloads\s*-->/giu, '')
  // Convert HTML fragments (electron-updater may supply HTML from GitHub releases) to lines,
  // while preserving inline backtick code spans such as `</DSML …>` or `<ThemedShell />`.
  const codeSpans = []
  let protectedText = text.replace(/`([^`\n]+)`/gu, (_, code) => {
    const idx = codeSpans.length
    codeSpans.push(code)
    return `\uE000${idx}\uE001`
  })
  // Strip remaining HTML comments (e.g. `<!-- alpha-source: ... -->`, `<!-- hotfix -->`)
  // even when the rest of the body is plain Markdown without HTML tags.
  protectedText = protectedText.replace(/<!--[\s\S]*?-->/gu, '')
  if (/<[a-z][\s\S]*>/iu.test(protectedText)) {
    text = protectedText
      .replace(/<\s*table\b[^>]*>[\s\S]*?<\s*\/\s*table\s*>/giu, '\n')
      .replace(/<\s*details\b[^>]*>[\s\S]*?<\s*\/\s*details\s*>/giu, '\n')
      .replace(/<\s*blockquote\b[^>]*>[\s\S]*?<\s*\/\s*blockquote\s*>/giu, '\n')
      .replace(/<\s*hr\b[^>]*\/?>/giu, '\n---\n')
      .replace(/<\s*h([1-6])\b[^>]*>/giu, (_, level) => `\n${'#'.repeat(Number(level))} `)
      .replace(/<\s*br\s*\/?>/giu, '\n')
      .replace(/<\s*\/(?:li|p|div|h[1-6]|tr)\s*>/giu, '\n')
      .replace(/<\s*li\b[^>]*>/giu, '- ')
      .replace(/<[^>]+>/gu, ' ')
    text = decodeEntities(text)
    text = text.replace(/\uE000(\d+)\uE001/gu, (_, idx) => `\`${codeSpans[Number(idx)] ?? ''}\``)
  } else {
    text = protectedText.replace(/\uE000(\d+)\uE001/gu, (_, idx) => `\`${codeSpans[Number(idx)] ?? ''}\``)
  }

  const bullets = []
  const prose = []
  const seenBullets = new Set()
  const seenProse = new Set()
  let inDownloads = false
  let sectionLang = null
  let sectionLangLevel = 0
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (trimmed === '') continue
    if (/^[-*_]{3,}$/u.test(trimmed)) {
      sectionLang = null
      sectionLangLevel = 0
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/u.exec(trimmed)
    if (heading !== null) {
      const level = heading[1].length
      const headingText = heading[2].trim()
      inDownloads = /^download\b|\u4e0b\u8f7d/iu.test(headingText)
      const detected = detectHeadingLang(headingText)
      if (detected === 'en' && sectionLang === 'zh' && level > sectionLangLevel && !EXPLICIT_EN_HEADING_RE.test(headingText)) {
        // Keep Chinese section context across ASCII-only topic subheadings (e.g. `### UI`, `### MCP`).
      } else if (detected !== undefined) {
        sectionLang = detected
        sectionLangLevel = detected === null ? 0 : level
      }
      continue
    }
    if (inDownloads || trimmed.startsWith('|') || trimmed.startsWith('>')) continue
    const bullet = /^(?:[-*•])\s+(.+)$/u.exec(trimmed)
    if (bullet !== null) {
      const cleaned = cleanNoteLine(bullet[1])
      if (cleaned !== '' && !BUILD_META_LINE_RE.test(cleaned) && !seenBullets.has(cleaned)) {
        seenBullets.add(cleaned)
        const lang = sectionLang ?? detectTextLang(cleaned)
        bullets.push({ text: cleaned, lang })
      }
    } else {
      const cleaned = cleanNoteLine(trimmed)
      if (cleaned !== '' && !BUILD_META_LINE_RE.test(cleaned) && !seenProse.has(cleaned)) {
        seenProse.add(cleaned)
        const lang = sectionLang ?? detectTextLang(cleaned)
        prose.push({ text: cleaned, lang })
      }
    }
  }

  const chosen = (bullets.length > 0
    ? pickItemsForLocale(bullets, locale)
    : pickItemsForLocale(prose, locale)).slice(0, maxItems)
  if (chosen.length === 0) return ''

  const out = []
  let used = 0
  for (const line of chosen) {
    const item = `• ${line}`
    const extra = out.length === 0 ? item.length : item.length + 1
    if (used + extra <= maxChars) {
      out.push(item)
      used += extra
    } else if (out.length === 0) {
      out.push(`${item.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`)
      break
    } else {
      break
    }
  }
  return out.join('\n')
}

export function parseVersion(version) {
  if (typeof version !== 'string') return null
  const value = version.replace(/^v/u, '')
  const separator = value.indexOf('-')
  const core = separator < 0 ? value : value.slice(0, separator)
  const pre = separator < 0 ? null : value.slice(separator + 1).split('.')
  const parts = core.split('.')
  if (parts.length > 3 || parts.some(part => !/^\d+$/u.test(part)) || pre?.some(part => !/^[0-9A-Za-z-]+$/u.test(part))) return null
  return {
    core: [0, 1, 2].map(index => (index < parts.length ? BigInt(parts[index]) : 0n)),
    pre,
  }
}

export function normalizeUpdateChannel(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized === 'stable' || normalized === 'alpha' ? normalized : null
}

export function defaultUpdateChannel(current) {
  const parsed = parseVersion(current)
  return parsed !== null && parsed.pre !== null ? 'alpha' : 'stable'
}

/**
 * Decide whether `candidate` is a safe, monotonic update from `current` on `channel`.
 * Follows standard SemVer ordering (`0.4.10-alpha.5 < 0.4.10`):
 * - Stable channel never installs prereleases. Switching back from an Alpha build
 *   (e.g. `0.4.10-alpha.5`) may land on the same-core stable release (`0.4.10`) or any
 *   higher stable release, but never on a lower one.
 * - Alpha channel installs any strictly newer SemVer version, including newer
 *   prereleases and the same-core stable promotion.
 */
export function isEligibleUpdate(candidate, current, channel) {
  const cand = parseVersion(candidate)
  const cur = parseVersion(current)
  if (cand === null || cur === null) return false
  const resolved = normalizeUpdateChannel(channel) ?? defaultUpdateChannel(current)
  if (resolved === 'stable' && cand.pre !== null) return false
  return isNewer(candidate, current)
}

export function isNewer(candidate, current) {
  const newer = parseVersion(candidate)
  const older = parseVersion(current)
  if (newer === null || older === null) return false
  for (let index = 0; index < 3; index += 1) {
    if (newer.core[index] !== older.core[index]) return newer.core[index] > older.core[index]
  }
  if (newer.pre === null) return older.pre !== null
  if (older.pre === null) return false
  for (let index = 0; index < Math.max(newer.pre.length, older.pre.length); index += 1) {
    const left = newer.pre[index]
    const right = older.pre[index]
    if (left === undefined) return false
    if (right === undefined) return true
    if (left === right) continue
    const leftNumeric = /^\d+$/u.test(left)
    const rightNumeric = /^\d+$/u.test(right)
    if (leftNumeric && rightNumeric) return BigInt(left) > BigInt(right)
    if (leftNumeric !== rightNumeric) return !leftNumeric
    return left > right
  }
  return false
}

export function isSameVersion(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) return false
  return !isNewer(left, right) && !isNewer(right, left)
}

export function compareVersionDesc(left, right) {
  if (isNewer(left, right)) return -1
  if (isNewer(right, left)) return 1
  return 0
}

/**
 * Lowest historical release eligible for automatic in-app rollback:
 * - v0.4.0 introduced `update-prefs.json` (`autoUpdate: false` honored on startup so old
 *   binaries do not immediately re-upgrade back over the rollback).
 * - v0.4.5 introduced coordination database `SCHEMA_VERSION = 4`; earlier builds refuse
 *   to open a schema-4 team database on restart.
 */
export const MIN_COMPATIBLE_ROLLBACK_VERSION = '0.4.5'

/**
 * Whether `candidate` is a valid explicit rollback target from `current`:
 * strictly older in SemVer order and at or above the compatibility floor so
 * background checks stay monotonic and rollbacks never target releases that
 * cannot honor `update-prefs.json` or open the current coordination schema.
 */
export function isRollbackEligible(candidate, current, { minVersion = MIN_COMPATIBLE_ROLLBACK_VERSION } = {}) {
  if (parseVersion(candidate) === null || parseVersion(current) === null) return false
  if (minVersion !== null && parseVersion(minVersion) !== null && isNewer(minVersion, candidate)) return false
  return isNewer(current, candidate)
}

/**
 * Checks `updateInfo.minimumSystemVersion` against the host OS release by comparing
 * numeric major.minor.patch tuples so Linux distro ABI tags (`6.8.0-45-generic`,
 * `6.6.105-microsoft-standard-WSL2`) and dirty-tree suffixes (`6.6.105+`) are neither
 * treated as SemVer prereleases nor rejected by strict SemVer parsing.
 */
export function isMinimumSystemVersionSatisfied(updateInfo, currentOs = osRelease()) {
  const minSys = typeof updateInfo?.minimumSystemVersion === 'string'
    ? updateInfo.minimumSystemVersion.trim()
    : ''
  if (minSys === '') return true
  const minParsed = parseVersion(minSys)
  if (minParsed === null) return true
  const rawOs = typeof currentOs === 'string' ? currentOs.trim() : ''
  const osCoreMatch = /^v?(\d+(?:\.\d+){0,2})(?:$|[-+])/u.exec(rawOs)
  if (!osCoreMatch) return true
  const osParsed = parseVersion(osCoreMatch[1])
  if (osParsed === null) return true
  for (let index = 0; index < 3; index += 1) {
    if (osParsed.core[index] !== minParsed.core[index]) {
      return osParsed.core[index] > minParsed.core[index]
    }
  }
  return true
}

export function cleanReleaseVersion(value) {
  if (typeof value !== 'string') return null
  const clean = value.trim().replace(/^v/u, '')
  return parseVersion(clean) !== null ? clean : null
}
