import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { crc32 } from 'node:zlib'

const asset = name => readFileSync(new URL(`../../assets/pwa/${name}`, import.meta.url))

export const DEFAULT_NAME = 'DS Bot'
const NAME_MAX = 40
const ICON_MAX_BYTES = 512 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// Control characters (C0 and C1) and the ones that turn the text direction around or hide
// part of it (U+200E, U+200F, U+061C, U+202A-202E, U+2066-2069) are refused; the joiner that
// emoji sequences need is not.
const NAME_REFUSED = /[\p{Cc}\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u

const nameOf = (value, label, warn) => {
  if (value === undefined) return null
  const text = typeof value === 'string' ? value.trim() : ''
  // Characters, not UTF-16 code units: an emoji counts once.
  if (text === '' || [...text].length > NAME_MAX || NAME_REFUSED.test(text)) {
    warn('ds-bot: brand.%s must be 1-%d characters without control or text-direction characters; keeping the default', label, NAME_MAX)
    return null
  }
  return text
}

// Walks the chunks of a PNG without decoding the image: the first is a 13-byte IHDR, each
// has its checksum right, at least one holds image data, and IEND is the last byte. Returns
// why a file is not whole, or null.
function pngProblem(bytes) {
  let at = 8
  let first = true
  let data = false
  while (at + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(at)
    const end = at + 12 + length
    if (end > bytes.length) return 'is cut short'
    const type = bytes.toString('latin1', at + 4, at + 8)
    if (first && (type !== 'IHDR' || length !== 13)) return 'has a missing or damaged header'
    first = false
    if (crc32(bytes.subarray(at + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return `has a damaged ${type} chunk`
    if (type === 'IDAT') data = true
    if (type === 'IEND') return !data ? 'has no image data' : end === bytes.length ? null : 'has data after its end'
    at = end
  }
  return 'is cut short'
}

// The icon is read once, here, from a file the profile names: nothing a visitor sends
// picks a path. It must be a regular file, small, and a square PNG by its content, not its
// extension. Only PNG is taken: it holds no script, and it is the one format that the
// manifest, the favicon and the Apple touch icon all accept.
export function readIcon(path, warn) {
  const fail = (why) => { warn('ds-bot: brand.icon %s: %s; keeping the default icon', path, why); return null }
  if (typeof path !== 'string' || path === '' || path.includes('\0')) return fail('must be a file path')
  if (!isAbsolute(path)) return fail('must be an absolute path')
  let bytes
  try {
    const real = realpathSync(path)
    const info = statSync(real)
    if (!info.isFile()) return fail('is not a file')
    if (info.size > ICON_MAX_BYTES) return fail(`is larger than ${ICON_MAX_BYTES / 1024} KB`)
    bytes = readFileSync(real)
  } catch (error) {
    return fail(error?.code === 'ENOENT' ? 'does not exist' : `cannot be read (${error?.code ?? 'error'})`)
  }
  if (bytes.length > ICON_MAX_BYTES) return fail(`is larger than ${ICON_MAX_BYTES / 1024} KB`)
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE) && bytes.subarray(12, 16).toString('latin1') === 'IHDR') {
    if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13) return fail('is a PNG with a missing or damaged header')
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    if (width !== height || width < 192 || width > 4096) return fail(`is ${width}x${height}; a PNG icon must be square, 192 to 4096 pixels (512x512 recommended)`)
    const problem = pngProblem(bytes)
    if (problem !== null) return fail(`is a PNG that ${problem}`)
    return { type: 'image/png', sizes: `${width}x${height}`, bytes }
  }
  return fail('is not a PNG image (other formats, SVG included, are not supported: export a square PNG)')
}

/**
 * The product name and icon the profile asks for. Anything missing or invalid falls
 * back to DS Bot's own, so an unset or wrong `brand` never changes or breaks the page.
 * @param {{ name?: string, shortName?: string, icon?: string } | undefined} config
 * @param {(template: string, ...args: unknown[]) => void} [warn]
 */
export function resolveBrand(config, warn = () => {}) {
  const set = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {}
  if (config !== undefined && set !== config) warn('ds-bot: brand must be a map of name, shortName and icon; keeping the defaults')
  const name = nameOf(set.name, 'name', warn) ?? DEFAULT_NAME
  const shortName = nameOf(set.shortName, 'shortName', warn) ?? name
  const icon = set.icon === undefined ? null : readIcon(set.icon, warn)
  return { name, shortName, icon, custom: name !== DEFAULT_NAME || icon !== null }
}

const escapeHtml = text => text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])

function manifestOf(brand) {
  const icons = brand.icon === null
    ? [
        { src: './icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: './icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: './icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ]
    // A custom image has no safe zone for a maskable crop, so it is offered as "any" only.
    : [{ src: './icon-512.png', sizes: brand.icon.sizes, type: brand.icon.type, purpose: 'any' }]
  return JSON.stringify({
    name: brand.name,
    short_name: brand.shortName,
    start_url: '../',
    scope: '../',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#ffffff',
    icons,
  }, null, 2) + '\n'
}

// Keep every URL relative to the index or manifest. A reverse proxy that mounts
// DSH below a path prefix then resolves the same routes without configuration.
export function brandHtml(html, brand = resolveBrand(undefined)) {
  const name = escapeHtml(brand.name)
  const short = escapeHtml(brand.shortName)
  return html
    .replace('<title>DeepSeek Harness</title>', () => `<title>${name}</title>${brand.name === DEFAULT_NAME ? '' : `<meta name="ds-bot-brand" content="${name}">`}`)
    .replace('content="DSH"', () => `content="${short}"`)
    .replace('href="./manifest.webmanifest"', 'href="./ds-bot/manifest.webmanifest"')
    .replace('href="./apple-touch-icon.png"', 'href="./ds-bot/apple-touch-icon.png"')
    .replaceAll(/href="\.\/favicon(?:-dark)?\.svg"/g, `href="./ds-bot/${brand.icon === null ? 'icon.svg' : 'icon-192.png'}"`)
}

function reply(response, type, body, locked = false) {
  response.writeHead(200, {
    'Content-Type': type,
    'Cache-Control': 'no-cache',
    ...(locked ? { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}),
  })
  response.end(body)
}

export function install(rt) {
  const brand = resolveBrand(rt.config?.brand, (...args) => rt.warn?.(...args))
  // What the interface needs to know: null while nothing is customized, so the state
  // a default install sends does not change.
  rt.brandView = () => brand.custom ? { name: brand.name, icon: brand.icon !== null } : null
  const icon = brand.icon
  const image = (name, type) => icon === null ? [name, type, asset(name), false] : [name, icon.type, icon.bytes, true]
  const routes = [
    ['manifest.webmanifest', 'application/manifest+json; charset=utf-8', manifestOf(brand), false],
    // A vector the browser cannot swap for a PNG: always DS Bot's own, never labelled as the brand icon.
    ['icon.svg', 'image/svg+xml', asset('icon.svg'), false],
    image('apple-touch-icon.png', 'image/png'),
    image('icon-192.png', 'image/png'),
    image('icon-512.png', 'image/png'),
    // Not offered for a custom icon (see manifestOf), but kept so the old URL still answers.
    image('icon-maskable-512.png', 'image/png'),
  ]
  const attach = (sub) => {
    const web = sub.webServer ?? sub.get?.('webServer')
    if (!web) return
    sub.effect(() => web.tapIndex(html => brandHtml(html, brand)), 'ds-bot: PWA name and icons')
    for (const [name, type, body, locked] of routes) {
      sub.effect(() => web.register({
        kind: 'exact',
        path: `/ds-bot/${name}`,
        handler: (request, response) => reply(response, type, body, locked),
      }), `ds-bot: PWA ${name}`)
    }
  }
  if (typeof rt.ctx.inject === 'function') {
    rt.ctx.inject(['webServer'], attach)
  } else if (rt.ctx.get?.('webServer') !== undefined) {
    attach({ webServer: rt.ctx.get('webServer'), effect: (execute, label) => rt.ctx.effect(execute, label) })
  }
}
