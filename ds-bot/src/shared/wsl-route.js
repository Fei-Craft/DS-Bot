// Pure WSL2 local-agent route helpers shared between host and client.
// Kept free of Node built-ins and global TextEncoder/TextDecoder so browser bundles,
// vm test sandboxes, and Node host modules can all import it directly.

export const WSL_ROUTE_PREFIX = 'local-wsl-'

const MAX_DISTRO_NAME_LEN = 128
const MAX_DISTRO_UTF8_BYTES = 512
const MAX_ENGINE_ID_LEN = 64
const HEX_RE = /^[0-9a-f]+$/
const ENGINE_ID_RE = /^[a-z0-9][a-z0-9-]*$/

function hasDisallowedDistroChar(name) {
  for (let i = 0; i < name.length; i += 1) {
    const c = name.charCodeAt(i)
    if (c < 0x20 || c === 0x7f || c === 0x2f || c === 0x5c) return true
  }
  return false
}

function utf8ToLowerHex(text) {
  let encoded
  try { encoded = encodeURIComponent(text) } catch { return null }
  let hex = ''
  for (let i = 0; i < encoded.length; i += 1) {
    if (encoded[i] === '%') {
      hex += encoded.slice(i + 1, i + 3).toLowerCase()
      i += 2
    } else {
      hex += encoded.charCodeAt(i).toString(16).padStart(2, '0')
    }
  }
  return hex
}

function lowerHexToUtf8(hex) {
  if (hex.length === 0 || hex.length % 2 !== 0 || hex.length > MAX_DISTRO_UTF8_BYTES * 2 || !HEX_RE.test(hex)) return null
  try {
    return decodeURIComponent(hex.replace(/../g, '%$&'))
  } catch {
    return null
  }
}

export function isValidWslDistroName(name) {
  if (typeof name !== 'string') return false
  if (name.length === 0 || name.length > MAX_DISTRO_NAME_LEN) return false
  if (name.trim() !== name || name.startsWith('-') || name === '.' || name === '..') return false
  if (hasDisallowedDistroChar(name)) return false
  const hex = utf8ToLowerHex(name)
  return hex !== null && hex.length > 0 && hex.length <= MAX_DISTRO_UTF8_BYTES * 2
}

function isValidWslEngineId(engineId) {
  if (typeof engineId !== 'string') return false
  if (engineId.length === 0 || engineId.length > MAX_ENGINE_ID_LEN) return false
  if (!ENGINE_ID_RE.test(engineId)) return false
  return !engineId.startsWith('acp-') && !engineId.startsWith('wsl-')
}

export function encodeWslRoute(distribution, engineId) {
  if (!isValidWslDistroName(distribution) || !isValidWslEngineId(engineId)) return null
  const hex = utf8ToLowerHex(distribution)
  return hex === null ? null : `${WSL_ROUTE_PREFIX}${hex}-${engineId}`
}

export function parseWslRoute(route) {
  if (typeof route !== 'string' || route.length === 0) return null
  const slash = route.indexOf('/')
  const provider = slash === -1 ? route : route.slice(0, slash)
  if (!provider.startsWith(WSL_ROUTE_PREFIX)) return null

  const rest = provider.slice(WSL_ROUTE_PREFIX.length)
  const dash = rest.indexOf('-')
  if (dash <= 0) return null

  const hex = rest.slice(0, dash)
  const engineId = rest.slice(dash + 1)
  if (!isValidWslEngineId(engineId)) return null

  const distribution = lowerHexToUtf8(hex)
  if (distribution === null || utf8ToLowerHex(distribution) !== hex || !isValidWslDistroName(distribution)) return null

  return {
    distribution,
    engineId,
    engineRoute: `local-${engineId}`,
    provider,
  }
}

export function isWslRoute(route) {
  return parseWslRoute(route) !== null
}

export function formatWslEngineName(baseName, distribution) {
  const base = String(baseName ?? '')
  return distribution ? `${base} · WSL · ${distribution}` : base
}
