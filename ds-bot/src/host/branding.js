import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { crc32, inflateSync } from 'node:zlib'

const asset = name => readFileSync(new URL(`../../assets/pwa/${name}`, import.meta.url))

export const DEFAULT_NAME = 'DS Bot'
const NAME_MAX = 40
const ICON_MAX_BYTES = 512 * 1024
// The icon is decoded once at start to prove it is a picture: the size limit keeps that small.
const ICON_MIN = 192
const ICON_MAX = 2048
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

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }
// Adam7: x start, y start, x step, y step of each pass.
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]

// The size of each scanline group in the decoded data (a filter byte, then the pixels), in
// order: one group for an ordinary image, up to seven for an interlaced one.
function scanlineGroups(width, height, bitsPerPixel, interlaced) {
  const passes = interlaced ? ADAM7 : [[0, 0, 1, 1]]
  const groups = []
  for (const [x0, y0, dx, dy] of passes) {
    const w = Math.ceil((width - x0) / dx)
    const h = Math.ceil((height - y0) / dy)
    if (w > 0 && h > 0) groups.push({ rows: h, rowBytes: 1 + Math.ceil((w * bitsPerPixel) / 8) })
  }
  return groups
}

// Walks the chunks of a PNG: the first is a 13-byte IHDR with a colour type and bit depth that
// exist, each chunk has its checksum right, the image data is in one run of chunks, and an empty
// IEND is the last chunk. Then it inflates the image data (never more than the size the header
// promises) and checks that it is one stream holding exactly the scanlines of that image, each
// with a filter byte from 0 to 4.
// Returns why a file is not whole, or null.
function pngProblem(bytes) {
  let at = 8
  let first = true
  const data = []
  let previous = null
  let palette = null
  while (at + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(at)
    const end = at + 12 + length
    if (end > bytes.length) return 'is cut short'
    const type = bytes.toString('latin1', at + 4, at + 8)
    if (first && (type !== 'IHDR' || length !== 13)) return 'has a missing or damaged header'
    first = false
    if (crc32(bytes.subarray(at + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return `has a damaged ${type} chunk`
    if (type === 'IHDR' && at !== 8) return 'has two headers'
    if (type === 'PLTE') {
      if (data.length > 0) return 'has a palette after its image data'
      if (palette !== null) return 'has two palettes'
      palette = length
    }
    if (type === 'IDAT') {
      if (data.length > 0 && previous !== 'IDAT') return 'has image data split by another chunk'
      data.push(bytes.subarray(at + 8, end - 4))
    }
    if (type === 'IEND') {
      if (length !== 0) return 'has an end chunk that is not empty'
      if (data.length === 0) return 'has no image data'
      if (end !== bytes.length) return 'has data after its end'
      return pictureProblem(bytes, Buffer.concat(data), palette)
    }
    previous = type
    at = end
  }
  return 'is cut short'
}

// An indexed picture (colour type 3) is drawn from its palette, so it needs one; a grey picture
// (types 0 and 4) must not have one; a colour picture (2 and 6) may carry one as a hint.
function paletteProblem(colour, depth, palette) {
  if (palette === null) return colour === 3 ? 'is an indexed picture without a palette' : null
  if (colour === 0 || colour === 4) return 'has a palette that a grey picture cannot have'
  const entries = palette / 3
  if (palette % 3 !== 0 || entries < 1 || entries > (colour === 3 ? 2 ** depth : 256)) return 'has a palette of a size that PNG does not allow'
  return null
}

function pictureProblem(bytes, compressed, palette) {
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  const depth = bytes[24]
  const colour = bytes[25]
  if (!DEPTHS[colour]?.includes(depth) || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) return 'has a colour type, bit depth or method that PNG does not have'
  const paletteIssue = paletteProblem(colour, depth, palette)
  if (paletteIssue !== null) return paletteIssue
  const groups = scanlineGroups(width, height, CHANNELS[colour] * depth, bytes[28] === 1)
  const expected = groups.reduce((sum, group) => sum + group.rows * group.rowBytes, 0)
  let raw
  try {
    const { buffer, engine } = inflateSync(compressed, { maxOutputLength: expected + 1, info: true })
    // Inflating stops where the stream ends, so anything after it would pass unseen.
    if (engine.bytesWritten !== compressed.length) return 'has data after its image data'
    raw = buffer
  } catch {
    return 'has image data that cannot be decoded'
  }
  if (raw.length !== expected) return 'has image data of the wrong size'
  let at = 0
  for (const { rows, rowBytes } of groups) {
    for (let row = 0; row < rows; row += 1, at += rowBytes) if (raw[at] > 4) return 'has a scanline with a filter that PNG does not have'
  }
  return null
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
  let fd
  try {
    // One open file for the check and the read: a path can name something else by the second
    // call. Non-blocking, so that a pipe is refused instead of waited for.
    fd = openSync(realpathSync(path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const info = fstatSync(fd)
    if (!info.isFile()) return fail('is not a file')
    if (info.size > ICON_MAX_BYTES) return fail(`is larger than ${ICON_MAX_BYTES / 1024} KB`)
    // Room for one byte past the limit, which a file that grew since the check would fill.
    const buffer = Buffer.alloc(ICON_MAX_BYTES + 1)
    let length = 0
    let read
    do {
      read = readSync(fd, buffer, length, buffer.length - length, null)
      length += read
    } while (read > 0 && length < buffer.length)
    bytes = Buffer.from(buffer.subarray(0, length))
  } catch (error) {
    return fail(error?.code === 'ENOENT' ? 'does not exist' : `cannot be read (${error?.code ?? 'error'})`)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  if (bytes.length > ICON_MAX_BYTES) return fail(`is larger than ${ICON_MAX_BYTES / 1024} KB`)
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE) && bytes.subarray(12, 16).toString('latin1') === 'IHDR') {
    if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13) return fail('is a PNG with a missing or damaged header')
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    if (width !== height || width < ICON_MIN || width > ICON_MAX) return fail(`is ${width}x${height}; a PNG icon must be square, ${ICON_MIN} to ${ICON_MAX} pixels (512x512 recommended)`)
    const problem = pngProblem(bytes)
    if (problem !== null) return fail(`is a PNG that ${problem}`)
    return { type: 'image/png', sizes: `${width}x${height}`, bytes, token: createHash('sha256').update(bytes).digest('hex').slice(0, 12) }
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
    // Before the brand's own meta is added: a product named DSH would be taken for the host's.
    .replace('content="DSH"', () => `content="${short}"`)
    .replace('<title>DeepSeek Harness</title>', () => `<title>${name}</title>${brand.name === DEFAULT_NAME ? '' : `<meta name="ds-bot-brand" content="${name}">`}`)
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
  // `icon` is false, or a short hash of the icon file: the client builds the icon's address from
  // it (`iconPath`), so a replaced file is a new address and a window picks it up.
  rt.brandView = () => brand.custom ? { name: brand.name, icon: brand.icon === null ? false : brand.icon.token } : null
  const icon = brand.icon
  const image = (name, type) => icon === null ? [name, type, asset(name), false] : [name, icon.type, icon.bytes, true]
  const routes = [
    ['manifest.webmanifest', 'application/manifest+json; charset=utf-8', manifestOf(brand), false],
    // A vector the browser cannot swap for a PNG: always DS Bot's own, never labelled as the brand icon.
    ['icon.svg', 'image/svg+xml', asset('icon.svg'), false],
    image('apple-touch-icon.png', 'image/png'),
    image('icon-192.png', 'image/png'),
    // The address the interface uses for the sidebar and the Back button (see brandView).
    ...(icon === null ? [] : [[`brand-${icon.token}.png`, icon.type, icon.bytes, true]]),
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
