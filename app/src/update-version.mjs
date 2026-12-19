// Pure SemVer parsing and update-channel eligibility helpers shared between
// `app/src/updates.mjs` and `app/src/updater-channel-provider.mjs`.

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
