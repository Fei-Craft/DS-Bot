import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

const asset = name => readFileSync(new URL(`../../assets/pwa/${name}`, import.meta.url))

export const DEFAULT_NAME = 'DS Bot'
const NAME_MAX = 40
const ICON_MAX_BYTES = 512 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
// An SVG shown by an <img> or <link> runs no script, but the file is also served as its own
// page, so only plain drawing markup is accepted: a short list of elements, no event
// attributes, and links only to a part of the same file. The response also carries a CSP.
const SVG_ELEMENTS = new Set(['svg', 'g', 'defs', 'title', 'desc', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'symbol', 'use', 'style', 'filter', 'marker'])
const SVG_FILTER = /^fe[a-z]+$/
const SVG_TAG = /<(\/?)([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)([^>]*?)(\/?)>/g
const SVG_ATTR = /\s+([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)\s*=\s*(?:"([^"]*)"|'([^']*)')/y
// Style text and every attribute value are read as CSS by the browser after the XML parser
// has decoded character references and CSS has decoded backslash escapes, so neither is
// allowed to appear. `url(` may point only into the same file (`#id`), and `image-set(`
// loads a file from a plain string, so it is refused too.
const SVG_CSS_ACTIVE = /[&\\]|@import|expression\s*\(|javascript:|image-set\s*\(|url\s*\(\s*(?!['"]?#)/i
const SVG_DOCTYPE = /[ \t\r\n]*<!DOCTYPE svg [^>[]*>/iy
const SVG_XML_DECLARATION = /^﻿?\s*<\?xml\s[^>]*\?>/i

// What may come before the root element: the XML declaration (only at the very start, with
// a space after `xml`, so `<?xml-stylesheet` is not taken for it), comments and one plain
// DOCTYPE. It is taken off by position, one step at a time and never by a pattern that
// can backtrack, so a file full of comments costs no more than its size. The DOCTYPE goes
// before the comments inside the markup do: a quoted `<!--` in its identifiers is not one.
export function stripSvgProlog(text) {
  let at = 0
  const declaration = SVG_XML_DECLARATION.exec(text)
  if (declaration !== null) at = declaration[0].length
  else if (text.charCodeAt(0) === 0xFEFF) at = 1
  let doctype = false
  for (;;) {
    while (/\s/.test(text[at] ?? '')) at += 1
    if (text.startsWith('<!--', at)) {
      const close = text.indexOf('-->', at + 4)
      if (close === -1) break
      at = close + 3
      continue
    }
    SVG_DOCTYPE.lastIndex = at
    if (!doctype && SVG_DOCTYPE.exec(text) !== null) {
      at = SVG_DOCTYPE.lastIndex
      doctype = true
      continue
    }
    break
  }
  return text.slice(at)
}

// The comments inside the markup, or null when one is not closed.
function withoutComments(text) {
  let out = ''
  let at = 0
  for (;;) {
    const open = text.indexOf('<!--', at)
    if (open === -1) return out + text.slice(at)
    const close = text.indexOf('-->', open + 4)
    if (close === -1) return null
    out += text.slice(at, open)
    at = close + 3
  }
}

// The reason an SVG is refused, or null. A prefix such as `s:script` is dropped before the
// name is looked up, so it cannot hide an element; a link must start with `#`, which also
// rules out `javascript:` written as character references. Inside a <style> element only
// its closing tag may appear: the browser joins the direct text of the element, so a tag
// inside it must not be able to split a keyword or hide a second element.
export function svgProblem(text) {
  const body = withoutComments(stripSvgProlog(text))
  if (body === null) return 'has a comment that is not closed'
  if (body.includes('<!') || body.includes('<?')) return 'has a declaration or processing instruction other than the XML declaration, a plain DOCTYPE or a comment'
  // A "<" is not allowed inside a tag, an attribute value or text, so one tag that runs into
  // the next is not well-formed. Checking it first also keeps the tag pattern below linear.
  if (/<[^<>]*</.test(body)) return 'is not well-formed'
  let bad = false
  let tags = 0
  let styleFrom = -1
  const styles = []
  for (const match of body.matchAll(SVG_TAG)) {
    const [whole, closing, name, attributes, selfClosing] = match
    tags += 1
    const local = name.slice(name.indexOf(':') + 1).toLowerCase()
    if (!SVG_ELEMENTS.has(local) && !SVG_FILTER.test(local)) bad = true
    if (styleFrom !== -1) {
      if (closing === '/' && local === 'style' && selfClosing === '' && attributes.trim() === '') {
        styles.push(body.slice(styleFrom, match.index))
        styleFrom = -1
      } else bad = true
      continue
    }
    if (closing === '/') {
      if (local === 'style') bad = true
      continue
    }
    let from = 0
    for (;;) {
      SVG_ATTR.lastIndex = from
      const attribute = SVG_ATTR.exec(attributes)
      if (attribute === null) break
      from = SVG_ATTR.lastIndex
      const key = attribute[1].slice(attribute[1].indexOf(':') + 1).toLowerCase()
      const value = attribute[2] ?? attribute[3] ?? ''
      if (key.startsWith('on') || (key === 'href' && !value.startsWith('#')) || SVG_CSS_ACTIVE.test(value)) bad = true
    }
    if (attributes.slice(from).trim() !== '') bad = true
    if (local === 'style' && selfClosing === '') styleFrom = match.index + whole.length
  }
  if (bad || tags === 0 || styleFrom !== -1 || styles.some(css => SVG_CSS_ACTIVE.test(css)) || body.replace(SVG_TAG, '').includes('<')) return 'has an element, attribute or link that is not plain drawing markup'
  return null
}

const nameOf = (value, label, warn) => {
  if (value === undefined) return null
  const text = typeof value === 'string' ? value.trim() : ''
  // eslint-disable-next-line no-control-regex
  if (text === '' || text.length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(text)) {
    warn('ds-bot: brand.%s must be 1-%d characters without control characters; keeping the default', label, NAME_MAX)
    return null
  }
  return text
}

// The icon is read once, here, from a file the profile names: nothing a visitor sends
// picks a path. It must be a regular file, small, and a square PNG or a plain SVG by its
// content, not its extension.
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
    return { type: 'image/png', sizes: `${width}x${height}`, bytes }
  }
  const text = bytes.toString('utf8')
  if (/^\s*<svg[\s>]/i.test(stripSvgProlog(text))) {
    const problem = svgProblem(text)
    if (problem !== null) return fail(`is an SVG that ${problem}`)
    return { type: 'image/svg+xml', sizes: 'any', bytes }
  }
  return fail('is neither a PNG nor an SVG image')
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
    .replace('<title>DeepSeek Harness</title>', () => `<title>${name}</title>`)
    .replace('content="DSH"', () => `content="${short}"`)
    .replace('href="./manifest.webmanifest"', 'href="./ds-bot/manifest.webmanifest"')
    .replace('href="./apple-touch-icon.png"', 'href="./ds-bot/apple-touch-icon.png"')
    .replaceAll(/href="\.\/favicon(?:-dark)?\.svg"/g, 'href="./ds-bot/icon.svg"')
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
    image('icon.svg', 'image/svg+xml'),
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
