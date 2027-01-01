// Deterministic check and format script for sharded i18n locale catalogs.
//
//   node scripts/check-locales.mjs           exits 1 on unsorted, unformatted, duplicate, or misaligned shards
//   node scripts/check-locales.mjs --check   same as above
//   node scripts/check-locales.mjs --write   sorts and formats every domain JSON file in place
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export const LOCALE_IDS = ['zh', 'ja', 'ko', 'es', 'fr', 'de']

export const DEFAULT_LOCALES_DIR = resolve(import.meta.dirname, '..', 'src', 'client', 'locales')

// Standard UTF-16 code-point ordering stays 100% deterministic across OSes and ICU locales.
export function compareKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Scan raw JSON text for top-level object keys in source order and any duplicates
 * before JSON.parse drops duplicates or reorders integer-index keys.
 * Expects a flat JSON object (`{ "key": "value", ... }`).
 */
export function scanTopLevelJsonKeys(rawText) {
  const keys = []
  const duplicates = []
  const seen = new Set()
  let i = 0
  const n = rawText.length

  const skipWs = () => {
    while (i < n && (rawText[i] === ' ' || rawText[i] === '\t' || rawText[i] === '\r' || rawText[i] === '\n')) i += 1
  }
  const readString = () => {
    if (rawText[i] !== '"') return null
    const start = i
    i += 1
    while (i < n) {
      const ch = rawText[i]
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '"') {
        i += 1
        return JSON.parse(rawText.slice(start, i))
      }
      i += 1
    }
    return null
  }

  skipWs()
  if (rawText[i] !== '{') return { keys, duplicates }
  i += 1
  let depth = 1
  while (i < n && depth > 0) {
    skipWs()
    if (i >= n) break
    const ch = rawText[i]
    if (ch === '}') {
      depth -= 1
      i += 1
      continue
    }
    if (ch === '{' || ch === '[') {
      depth += 1
      i += 1
      continue
    }
    if (ch === ']') {
      depth -= 1
      i += 1
      continue
    }
    if (ch === '"') {
      const str = readString()
      if (str === null) break
      if (depth === 1) {
        const saved = i
        skipWs()
        if (rawText[i] === ':') {
          if (seen.has(str)) duplicates.push(str)
          else {
            seen.add(str)
            keys.push(str)
          }
          i += 1
          continue
        }
        i = saved
      }
      continue
    }
    i += 1
  }
  return { keys, duplicates }
}

export function findDuplicateJsonKeys(rawText) {
  return scanTopLevelJsonKeys(rawText).duplicates
}

export function formatShardObject(obj) {
  const keys = Object.keys(obj).sort(compareKeys)
  if (keys.length === 0) return '{}\n'
  // Serialize entries directly instead of via a plain object so non-negative integer
  // keys (e.g. "0", "10", "2") keep strict UTF-16 code-point order rather than JS array-index order.
  const lines = keys.map(key => `  ${JSON.stringify(key)}: ${JSON.stringify(obj[key])}`)
  return `{\n${lines.join(',\n')}\n}\n`
}

export function checkLocales({ localesDir = DEFAULT_LOCALES_DIR, locales = LOCALE_IDS, write = false } = {}) {
  const errors = []
  const updated = []
  const shardsByLocale = new Map()
  const keysByLocaleAndShard = new Map()
  const totalKeysByLocale = new Map()

  for (const lang of locales) {
    const langDir = join(localesDir, lang)
    let entries
    try {
      entries = readdirSync(langDir)
        .filter(name => name.endsWith('.json'))
        .sort(compareKeys)
    } catch (err) {
      errors.push(`${lang}: could not read locale shard directory (${err.message})`)
      continue
    }
    if (entries.length === 0) {
      errors.push(`${lang}: no domain JSON shards found in ${lang}/`)
      continue
    }
    shardsByLocale.set(lang, entries)
    const shardKeysMap = new Map()
    keysByLocaleAndShard.set(lang, shardKeysMap)

    const seenInLocale = new Map()
    for (const file of entries) {
      const filePath = join(langDir, file)
      const relPath = `${lang}/${file}`
      const buf = readFileSync(filePath)
      const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
      let raw
      try {
        raw = utf8Decoder.decode(hasBom ? buf.subarray(3) : buf)
      } catch (err) {
        errors.push(`${relPath}: invalid UTF-8 (${err.message})`)
        continue
      }

      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        errors.push(`${relPath}: invalid JSON (${err.message})`)
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push(`${relPath}: shard must be a JSON object`)
        continue
      }

      const { keys: rawKeys, duplicates: inlineDupes } = scanTopLevelJsonKeys(raw)
      for (const dup of inlineDupes) {
        errors.push(`${relPath}: duplicate key within shard: ${JSON.stringify(dup)}`)
      }

      const keys = Object.keys(parsed)
      shardKeysMap.set(file, new Set(keys))

      let hasNonStringValue = false
      for (const key of keys) {
        if (typeof parsed[key] !== 'string') {
          hasNonStringValue = true
          errors.push(`${relPath}: value for ${JSON.stringify(key)} must be a string`)
        }
        const prevShard = seenInLocale.get(key)
        if (prevShard !== undefined) {
          errors.push(`${relPath}: duplicate key across shards (also in ${lang}/${prevShard}): ${JSON.stringify(key)}`)
        } else {
          seenInLocale.set(key, file)
        }
      }

      const canAutoFormat = inlineDupes.length === 0 && !hasNonStringValue
      const formatHint = canAutoFormat ? '; run `node scripts/check-locales.mjs --write`' : ''
      const formatted = formatShardObject(parsed)
      // Normalize CRLF checkouts on Windows so canonical shards pass regardless of git core.autocrlf.
      const normalizedRaw = raw.replaceAll('\r\n', '\n')
      if (hasBom || normalizedRaw !== formatted) {
        if (write) {
          if (canAutoFormat) {
            writeFileSync(filePath, formatted, 'utf8')
            updated.push(relPath)
          } else if (hasBom) {
            errors.push(`${relPath}: unexpected UTF-8 BOM`)
          }
        } else {
          if (hasBom) {
            errors.push(`${relPath}: unexpected UTF-8 BOM${formatHint}`)
          }
          if (normalizedRaw !== formatted) {
            // Compare against raw JSON key order so integer-index keys ("0", "10", "2")
            // that are already sorted in source order report a formatting error rather than a sort error.
            const sortedKeys = [...rawKeys].sort(compareKeys)
            const firstOutOfOrder = rawKeys.findIndex((k, idx) => k !== sortedKeys[idx])
            if (firstOutOfOrder >= 0) {
              errors.push(`${relPath}: keys are not in alphabetical order (first mismatch at index ${firstOutOfOrder}: ${JSON.stringify(rawKeys[firstOutOfOrder])})${formatHint}`)
            } else {
              errors.push(`${relPath}: formatting does not match canonical JSON${formatHint}`)
            }
          }
        }
      }
    }
    totalKeysByLocale.set(lang, seenInLocale.size)
  }

  // Assert shard filenames and per-shard key sets align across all primary locales.
  const baseLang = locales[0]
  const baseShards = shardsByLocale.get(baseLang)
  const baseShardKeys = keysByLocaleAndShard.get(baseLang)
  if (baseShards && baseShardKeys) {
    for (const lang of locales.slice(1)) {
      const langShards = shardsByLocale.get(lang)
      const langShardKeys = keysByLocaleAndShard.get(lang)
      if (!langShards || !langShardKeys) continue

      const missingShards = baseShards.filter(f => !langShards.includes(f))
      const extraShards = langShards.filter(f => !baseShards.includes(f))
      if (missingShards.length > 0) {
        errors.push(`${lang}: missing shard file(s) compared to ${baseLang}: ${missingShards.join(', ')}`)
      }
      if (extraShards.length > 0) {
        errors.push(`${lang}: unexpected extra shard file(s) compared to ${baseLang}: ${extraShards.join(', ')}`)
      }

      for (const file of baseShards) {
        const expected = baseShardKeys.get(file)
        const actual = langShardKeys.get(file)
        if (!expected || !actual) continue
        for (const key of expected) {
          if (!actual.has(key)) {
            errors.push(`${lang}/${file}: missing key present in ${baseLang}/${file}: ${JSON.stringify(key)}`)
          }
        }
        for (const key of actual) {
          if (!expected.has(key)) {
            errors.push(`${lang}/${file}: extra key not present in ${baseLang}/${file}: ${JSON.stringify(key)}`)
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    updated,
    shardsByLocale,
    totalKeysByLocale,
  }
}

// import.meta.url is the realpath Node loaded; argv keeps the caller's spelling, a
// symlink, or a Windows short path. Compare both after native realpath.
export function canonicalPath(target) {
  try { return realpathSync.native(target) } catch { return resolve(target) }
}

export function invokedDirectly(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  return argv1 !== undefined && canonicalPath(argv1) === canonicalPath(fileURLToPath(moduleUrl))
}

if (invokedDirectly()) {
  const write = process.argv.includes('--write') || process.argv.includes('--format')
  const result = checkLocales({ write })
  if (write && result.updated.length > 0) {
    console.log(`Formatted ${result.updated.length} locale shard(s):\n${result.updated.map(f => `  - ${f}`).join('\n')}`)
  }
  if (!result.ok) {
    console.error(`Locale shard check failed with ${result.errors.length} error(s):\n${result.errors.map(e => `  - ${e}`).join('\n')}`)
    process.exit(1)
  }
  const baseCount = result.totalKeysByLocale.get(LOCALE_IDS[0]) ?? 0
  const shardCount = result.shardsByLocale.get(LOCALE_IDS[0])?.length ?? 0
  console.log(`OK: ${LOCALE_IDS.length} locales × ${shardCount} domain shards (${baseCount} keys each)`)
}
