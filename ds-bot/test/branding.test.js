import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { brandHtml, install, readIcon, resolveBrand } from '../src/host/branding.js'
import { brandLook, brandNameOf, installTitle, servedName, shownName } from '../src/client/branding.js'
import { noticeText } from '../src/client/notify.js'
import { EMPTY_ROSTER, indexRoster } from '../src/client/sources.js'
import { LIVE_ROSTER_FIELDS, diffLiveRosterFields } from '../src/client/team-core/pull.js'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

test('the browser title stays DS Bot after the host script updates it', () => {
  let callback
  let disconnected = false
  class Observer {
    constructor(fn) { callback = fn }
    observe() {}
    disconnect() { disconnected = true }
  }
  const document = { title: 'DeepSeek Harness', head: { querySelector: () => ({}) } }
  const dispose = installTitle(document, Observer)
  assert.equal(document.title, 'DS Bot')
  document.title = 'DeepSeek Harness'
  callback()
  assert.equal(document.title, 'DS Bot')
  dispose()
  assert.equal(disconnected, true)
})

test('a document without a title element still gets the DS Bot title', () => {
  class Observer {
    observe() { assert.fail('nothing to observe') }
    disconnect() {}
  }
  const document = { title: 'DeepSeek Harness', head: { querySelector: () => null } }
  const dispose = installTitle(document, Observer)
  assert.equal(document.title, 'DS Bot')
  assert.doesNotThrow(dispose)
})

test('a title element created by setting document.title is observed', () => {
  let observed = null
  let callback
  class Observer {
    constructor(fn) { callback = fn }
    observe(target) { observed = target }
    disconnect() {}
  }
  let currentTitle = ''
  let titleElement = null
  const document = {
    get title() { return currentTitle },
    set title(value) {
      currentTitle = value
      titleElement ??= { tagName: 'TITLE' }
    },
    head: { querySelector: () => titleElement },
  }
  const dispose = installTitle(document, Observer)
  assert.equal(document.title, 'DS Bot')
  assert.equal(observed, titleElement)
  document.title = 'DeepSeek Harness'
  callback()
  assert.equal(document.title, 'DS Bot')
  dispose()
})

test('the Web index and install metadata use DS Bot branding', () => {
  const html = brandHtml(`<!doctype html><head>
    <link rel="manifest" href="./manifest.webmanifest" />
    <link rel="apple-touch-icon" href="./apple-touch-icon.png" />
    <meta name="apple-mobile-web-app-title" content="DSH" />
    <link rel="icon" href="./favicon-dark.svg" media="(prefers-color-scheme: dark)" />
    <link rel="icon" href="./favicon.svg" media="(prefers-color-scheme: light)" />
    <title>DeepSeek Harness</title>
  </head>`)
  assert.match(html, /<title>DS Bot<\/title>/)
  assert.match(html, /content="DS Bot"/)
  assert.match(html, /href="\.\/ds-bot\/manifest\.webmanifest"/)
  assert.match(html, /href="\.\/ds-bot\/apple-touch-icon\.png"/)
  assert.equal(html.match(/href="\.\/ds-bot\/icon\.svg"/g)?.length, 2)
  assert.doesNotMatch(html, /DeepSeek Harness|content="DSH"/)
})

test('the PWA routes serve a scoped manifest and original DS Bot icons', () => {
  const routes = new Map()
  let transform
  const web = {
    tapIndex(fn) { transform = fn; return () => {} },
    register(route) { routes.set(route.path, route); return () => {} },
  }
  const ctx = { get: name => name === 'webServer' ? web : undefined, effect: fn => fn() }
  install({ ctx })
  assert.equal(typeof transform, 'function')
  for (const path of [
    '/ds-bot/apple-touch-icon.png',
    '/ds-bot/icon.svg',
    '/ds-bot/icon-192.png',
    '/ds-bot/icon-512.png',
    '/ds-bot/icon-maskable-512.png',
    '/ds-bot/manifest.webmanifest',
  ]) assert.ok(routes.has(path), path)
  assert.equal(routes.size, 6)

  let body
  let headers
  routes.get('/ds-bot/manifest.webmanifest').handler({}, {
    writeHead(status, value) { assert.equal(status, 200); headers = value },
    end(value) { body = value },
  })
  assert.equal(headers['Content-Type'], 'application/manifest+json; charset=utf-8')
  const manifest = JSON.parse(body)
  assert.equal(manifest.name, 'DS Bot')
  assert.equal(manifest.short_name, 'DS Bot')
  assert.equal(manifest.start_url, '../')
  assert.equal(manifest.scope, '../')
  assert.deepEqual(manifest.icons.map(icon => icon.sizes), ['192x192', '512x512', '512x512'])

  for (const path of routes.keys()) {
    if (path.endsWith('.png')) assert.ok(routes.get(path).handler)
  }
  install({ ctx: { get: () => undefined } })
})

test('install attaches through ctx.inject when webServer arrives late', () => {
  const routes = new Map()
  let transform
  let injectedDeps
  let attachFn
  const web = {
    tapIndex(fn) { transform = fn; return () => {} },
    register(route) { routes.set(route.path, route); return () => {} },
  }
  const ctx = {
    inject(deps, fn) { injectedDeps = deps; attachFn = fn },
    get: () => undefined,
  }
  install({ ctx })
  assert.deepEqual(injectedDeps, ['webServer'])
  assert.equal(routes.size, 0)
  attachFn({ webServer: web, effect: fn => fn() })
  assert.equal(typeof transform, 'function')
  assert.equal(routes.size, 6)
})

// A whole PNG: signature, IHDR, one IDAT and IEND with their checksums. The picture is blank
// (every scanline starts with filter 0), and the host inflates and measures it. A size no icon
// may have (so the size check refuses it first) gets a short stand-in, not 100 MB of rows.
const chunk = (type, data = Buffer.alloc(0)) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), 8 + data.length)
  return out
}
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const rawSize = (width, height, depth, colour, interlace) => (interlace ? ADAM7 : [[0, 0, 1, 1]]).reduce((sum, [x0, y0, dx, dy]) => {
  const w = Math.ceil((width - x0) / dx)
  const h = Math.ceil((height - y0) / dy)
  return w > 0 && h > 0 ? sum + h * (1 + Math.ceil((w * CHANNELS[colour] * depth) / 8)) : sum
}, 0)
const pngParts = (width, height = width, { depth = 8, colour = 6, interlace = 0, raw, palette = colour === 3 ? Buffer.alloc(3 * Math.min(256, 2 ** depth)) : null } = {}) => {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([depth, colour, 0, 0, interlace], 8)
  const size = rawSize(width, height, depth, colour, interlace)
  const picture = raw ?? (size <= 20_000_000 ? Buffer.alloc(size) : Buffer.alloc(32))
  return {
    signature: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ihdr: chunk('IHDR', header),
    plte: palette === null ? Buffer.alloc(0) : chunk('PLTE', palette),
    idat: chunk('IDAT', deflateSync(picture)),
    iend: chunk('IEND'),
    size,
  }
}
const png = (width, height = width, options) => {
  const { signature, ihdr, plte, idat, iend } = pngParts(width, height, options)
  return Buffer.concat([signature, ihdr, plte, idat, iend])
}
const tokenOf = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 12)

function withFiles(files, run) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-brand-'))
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
    return run(dir)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
const collect = () => { const lines = []; return { lines, warn: (template, ...args) => lines.push([template, ...args].join(' ')) } }

function serve(config) {
  const routes = new Map()
  let transform
  const web = {
    tapIndex(fn) { transform = fn; return () => {} },
    register(route) { routes.set(route.path, route); return () => {} },
  }
  const rt = { config, ctx: { get: name => name === 'webServer' ? web : undefined, effect: fn => fn() }, warn() {} }
  install(rt)
  const fetch = (path) => {
    let status, headers, body
    routes.get(path).handler({}, { writeHead(code, value) { status = code; headers = value }, end(value) { body = value } })
    return { status, headers, body }
  }
  return { rt, routes, transform, fetch }
}

test('without a brand the page, manifest and state are exactly as before', () => {
  const { rt, transform, fetch } = serve({})
  assert.equal(rt.brandView(), null)
  assert.equal(serve(undefined).rt.brandView(), null)
  const manifest = JSON.parse(fetch('/ds-bot/manifest.webmanifest').body)
  assert.equal(manifest.name, 'DS Bot')
  assert.equal(manifest.short_name, 'DS Bot')
  assert.deepEqual(manifest.icons.map(icon => icon.purpose), ['any', 'any', 'maskable'])
  assert.equal(fetch('/ds-bot/icon-512.png').headers['Content-Security-Policy'], undefined)
  assert.match(transform('<title>DeepSeek Harness</title>'), /<title>DS Bot<\/title>/)
})

test('a brand name sets the title, the app name and the manifest', () => {
  const { rt, transform, fetch } = serve({ brand: { name: 'Acme Desk', shortName: 'Acme' } })
  assert.deepEqual(rt.brandView(), { name: 'Acme Desk', icon: false })
  const html = transform('<title>DeepSeek Harness</title><meta name="apple-mobile-web-app-title" content="DSH" />')
  assert.match(html, /<title>Acme Desk<\/title>/)
  assert.match(html, /content="Acme"/)
  const manifest = JSON.parse(fetch('/ds-bot/manifest.webmanifest').body)
  assert.equal(manifest.name, 'Acme Desk')
  assert.equal(manifest.short_name, 'Acme')
  assert.deepEqual(manifest.icons.map(icon => icon.src), ['./icon-192.png', './icon-512.png', './icon-maskable-512.png'])
})

test('a product name that is DSH keeps its place in the page', () => {
  const html = brandHtml('<title>DeepSeek Harness</title><meta name="apple-mobile-web-app-title" content="DSH" />', resolveBrand({ name: 'DSH', shortName: 'Acme' }))
  assert.match(html, /<meta name="ds-bot-brand" content="DSH">/)
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="Acme" \/>/)
})

test('the short name follows the name, and a name is escaped in the page', () => {
  assert.equal(resolveBrand({ name: 'Acme Desk' }).shortName, 'Acme Desk')
  const html = brandHtml('<title>DeepSeek Harness</title><meta content="DSH" />', resolveBrand({ name: 'A & "B" <i>' }))
  assert.match(html, /<title>A &amp; &quot;B&quot; &lt;i&gt;<\/title>/)
  assert.match(html, /content="A &amp; &quot;B&quot; &lt;i&gt;"/)
  assert.doesNotMatch(html, /<i>/)
})

test('an invalid name or a non-map brand keeps the defaults and says why', () => {
  const log = collect()
  for (const name of ['', '   ', 'x'.repeat(41), 'a\nb', 7]) {
    assert.equal(resolveBrand({ name }, log.warn).name, 'DS Bot')
  }
  assert.equal(log.lines.length, 5)
  assert.equal(resolveBrand('Acme', log.warn).custom, false)
  assert.equal(log.lines.length, 6)
  assert.equal(resolveBrand(undefined, log.warn).custom, false)
  assert.equal(log.lines.length, 6)
})

test('an icon is read once from a file, by content, and must be a square PNG', () => {
  withFiles({ 'ok.png': png(512), 'wide.png': png(512, 256), 'tiny.png': png(64), 'huge.png': png(5000), 'text.png': 'not an image', 'big.png': Buffer.concat([png(512), Buffer.alloc(600 * 1024)]) }, (dir) => {
    const log = collect()
    const icon = readIcon(join(dir, 'ok.png'), log.warn)
    assert.deepEqual([icon.type, icon.sizes], ['image/png', '512x512'])
    assert.deepEqual(log.lines, [])
    for (const bad of ['wide.png', 'tiny.png', 'huge.png', 'text.png', 'big.png', 'missing.png']) {
      assert.equal(readIcon(join(dir, bad), log.warn), null, bad)
    }
    assert.equal(log.lines.length, 6)
    assert.ok(log.lines.every(line => line.includes('keeping the default icon')))
    assert.equal(readIcon(dir, log.warn), null)
    for (const path of ['ok.png', './ok.png', '../ok.png', '', 'a\0b', 5, null]) assert.equal(readIcon(path, log.warn), null, String(path))
  })
})

test('an SVG, or any other file that is not a PNG, is refused and says how to fix it', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>'
  withFiles({
    'plain.svg': svg,
    'script.svg': svg.replace('<rect', '<script>alert(1)</script><rect'),
    'page.html': '<!doctype html><title>x</title>',
    'empty.png': '',
    'comments.svg': '<!--a-->'.repeat(50000) + svg,
  }, (dir) => {
    const log = collect()
    for (const name of ['plain.svg', 'script.svg', 'page.html', 'empty.png', 'comments.svg']) assert.equal(readIcon(join(dir, name), log.warn), null, name)
    assert.equal(log.lines.length, 5)
    assert.ok(log.lines.every(line => line.includes('keeping the default icon')))
    assert.ok(log.lines.every(line => line.includes('not a PNG image')))
  })
})

test('a symlink to an image is followed to the image, and one to a folder is refused', { skip: process.platform === 'win32' }, () => {
  withFiles({ 'real.png': png(256) }, (dir) => {
    mkdirSync(join(dir, 'folder'))
    symlinkSync(join(dir, 'real.png'), join(dir, 'link.png'))
    symlinkSync(join(dir, 'folder'), join(dir, 'dirlink.png'))
    assert.equal(readIcon(join(dir, 'link.png'), () => {}).sizes, '256x256')
    assert.equal(readIcon(join(dir, 'dirlink.png'), () => {}), null)
  })
})

test('a brand icon is served on every PNG icon route with a locked-down policy, and icon.svg stays the DS Bot one', () => {
  withFiles({ 'logo.png': png(512) }, (dir) => {
    const { rt, routes, fetch } = serve({ brand: { name: 'Acme Desk', icon: join(dir, 'logo.png') } })
    const token = tokenOf(png(512))
    assert.deepEqual(rt.brandView(), { name: 'Acme Desk', icon: token })
    assert.equal(routes.size, 7)
    for (const path of ['/ds-bot/apple-touch-icon.png', '/ds-bot/icon-192.png', '/ds-bot/icon-512.png', '/ds-bot/icon-maskable-512.png', `/ds-bot/brand-${token}.png`]) {
      const { headers, body } = fetch(path)
      assert.equal(headers['Content-Type'], 'image/png', path)
      assert.equal(headers['X-Content-Type-Options'], 'nosniff', path)
      assert.match(headers['Content-Security-Policy'], /sandbox/)
      assert.equal(body.length, png(512).length)
    }
    const vector = fetch('/ds-bot/icon.svg')
    assert.equal(vector.headers['Content-Type'], 'image/svg+xml')
    assert.equal(vector.headers['Content-Security-Policy'], undefined)
    assert.match(String(vector.body), /<svg/)
    const manifest = JSON.parse(fetch('/ds-bot/manifest.webmanifest').body)
    assert.deepEqual(manifest.icons, [{ src: './icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }])

    const page = brandHtml('<link rel="icon" href="./favicon.svg" /><link rel="icon" href="./favicon-dark.svg" /><title>DeepSeek Harness</title>', resolveBrand({ icon: join(dir, 'logo.png') }))
    assert.equal(page.match(/href="\.\/ds-bot\/icon-192\.png"/g)?.length, 2)
    assert.doesNotMatch(page, /icon\.svg/)
  })
})

test('a wrong icon path leaves the default icon and the rest of the brand in place', () => {
  const warned = []
  const web = { tapIndex() { return () => {} }, register() { return () => {} } }
  const rt = { config: { brand: { name: 'Acme Desk', icon: 'relative/logo.png' } }, ctx: { get: () => web, effect: fn => fn() }, warn: (...args) => warned.push(args) }
  install(rt)
  assert.deepEqual(rt.brandView(), { name: 'Acme Desk', icon: false })
  assert.equal(warned.length, 1)
})

test('the client names the product from the roster brand and keeps DS Bot without one', () => {
  assert.equal(brandNameOf(null), 'DS Bot')
  assert.equal(brandNameOf({ name: '' }), 'DS Bot')
  assert.equal(brandNameOf({ name: 'Acme Desk', icon: false }), 'Acme Desk')
  const look = { shape: 'whale', color: 'deepseek' }
  assert.equal(brandLook(look, null, 'http://host/'), look)
  assert.equal(brandLook(look, { name: 'Acme Desk', icon: false }, 'http://host/'), look)
  assert.deepEqual(brandLook(look, { name: 'Acme', icon: 'a1b2c3d4e5f6' }, 'http://host/app/'), { ...look, image: 'http://host/app/ds-bot/brand-a1b2c3d4e5f6.png' })
  assert.equal(brandLook(look, { name: 'Acme', icon: 'a1b2c3d4e5f6' }, undefined), look)
  // A page with no address of its own has nothing to resolve the icon against.
  for (const base of ['about:blank', 'about:srcdoc', 'data:text/html,x']) assert.equal(brandLook(look, { name: 'Acme', icon: 'a1b2c3d4e5f6' }, base), look, base)
  for (const icon of [true, '', '../x', 'A1B2C3D4E5F6', 'a1b2c3d4e5f', 'a1b2c3d4e5f67']) assert.equal(brandLook(look, { name: 'Acme', icon }, 'http://host/'), look, String(icon))
  assert.equal(noticeText({ title: ' ', kind: 'reply', product: 'Acme Desk' }).title, 'Acme Desk')
  assert.equal(noticeText({ title: 'Ops', kind: 'reply', product: 'Acme Desk' }).title, 'Ops')
})

test('the browser title follows the roster brand when it arrives', () => {
  let snapshot = {}
  let listener
  const source = { getSnapshot: () => snapshot, subscribe(fn) { listener = fn; return () => { listener = undefined } } }
  class Observer { observe() {} disconnect() {} }
  const document = { title: 'DeepSeek Harness', head: { querySelector: () => null } }
  const dispose = installTitle(document, Observer, source)
  assert.equal(document.title, 'DS Bot')
  snapshot = { brand: { name: 'Acme Desk', icon: false } }
  listener()
  assert.equal(document.title, 'Acme Desk')
  dispose()
  assert.equal(listener, undefined)
})

test('a PNG cut short, or with a damaged header, is refused instead of crashing the start', () => {
  const full = png(512)
  const files = { 'wrong-length.png': Buffer.concat([full.subarray(0, 8), Buffer.from([0, 0, 0, 7]), full.subarray(12)]) }
  for (let length = 8; length < full.length; length += 1) files[`cut-${length}.png`] = full.subarray(0, length)
  withFiles(files, (dir) => {
    const log = collect()
    for (const name of Object.keys(files)) assert.doesNotThrow(() => assert.equal(readIcon(join(dir, name), log.warn), null, name), name)
    assert.equal(log.lines.length, Object.keys(files).length)
    assert.ok(log.lines.some(line => line.includes('missing or damaged header')))
  })
})

test('a PNG that is not whole is refused: no image data, a damaged chunk, no end or data after it', () => {
  const { signature, ihdr, idat, iend } = pngParts(512)
  const damaged = Buffer.from(idat)
  damaged[10] ^= 0xff
  // One compressed stream cut in two, as PNG writers do with large pictures.
  const stream = idat.subarray(8, -4)
  const [head, tail] = [chunk('IDAT', stream.subarray(0, 10)), chunk('IDAT', stream.subarray(10))]
  const files = {
    'whole.png': Buffer.concat([signature, ihdr, idat, iend]),
    'two-idat.png': Buffer.concat([signature, ihdr, head, tail, iend]),
    'stream-twice.png': Buffer.concat([signature, ihdr, idat, idat, iend]),
    'split-run.png': Buffer.concat([signature, ihdr, head, chunk('tEXt', Buffer.from('a\0b')), tail, iend]),
    'full-end.png': Buffer.concat([signature, ihdr, idat, chunk('IEND', Buffer.from('tail'))]),
    'two-headers.png': Buffer.concat([signature, ihdr, ihdr, idat, iend]),
    'header-only.png': Buffer.concat([signature, ihdr]),
    'no-data.png': Buffer.concat([signature, ihdr, iend]),
    'bad-crc.png': Buffer.concat([signature, ihdr, damaged, iend]),
    'no-end.png': Buffer.concat([signature, ihdr, idat]),
    'after-end.png': Buffer.concat([signature, ihdr, idat, iend, Buffer.from('tail')]),
  }
  withFiles(files, (dir) => {
    const log = collect()
    assert.equal(readIcon(join(dir, 'whole.png'), log.warn).sizes, '512x512')
    assert.equal(readIcon(join(dir, 'two-idat.png'), log.warn).sizes, '512x512')
    assert.deepEqual(log.lines, [])
    const why = {}
    for (const name of ['header-only.png', 'no-data.png', 'bad-crc.png', 'no-end.png', 'after-end.png', 'stream-twice.png', 'split-run.png', 'full-end.png', 'two-headers.png']) {
      const before = log.lines.length
      assert.equal(readIcon(join(dir, name), log.warn), null, name)
      why[name] = log.lines[before]
    }
    assert.match(why['header-only.png'], /cut short/)
    assert.match(why['no-data.png'], /no image data/)
    assert.match(why['stream-twice.png'], /data after its image data/)
    assert.match(why['split-run.png'], /split by another chunk/)
    assert.match(why['full-end.png'], /end chunk that is not empty/)
    assert.match(why['two-headers.png'], /two headers/)
    assert.match(why['bad-crc.png'], /damaged IDAT chunk/)
    assert.match(why['no-end.png'], /cut short/)
    assert.match(why['after-end.png'], /data after its end/)
  })
})

test('a brand written as a list is refused like any other wrong shape', () => {
  const log = collect()
  assert.equal(resolveBrand([{ name: 'Acme Desk' }], log.warn).custom, false)
  assert.equal(log.lines.length, 1)
})

test('the title before the first state answer is the name the page was served with', () => {
  let snapshot = { ...EMPTY_ROSTER }
  let listener
  const source = { getSnapshot: () => snapshot, subscribe(fn) { listener = fn; return () => {} } }
  class Observer { observe() {} disconnect() {} }
  const served = name => ({ getAttribute: () => name })
  const pageWith = (name, title) => ({ title, head: { querySelector: selector => selector.startsWith('meta') ? (name === null ? null : served(name)) : null } })
  assert.equal(EMPTY_ROSTER.brand, null)

  const branded = pageWith('Acme Desk', 'Acme Desk')
  installTitle(branded, Observer, source)
  assert.equal(branded.title, 'Acme Desk')
  branded.title = 'DeepSeek Harness'
  listener()
  assert.equal(branded.title, 'Acme Desk')
  snapshot = { ...snapshot, ready: true, brand: { name: 'Beta Desk', icon: false } }
  listener()
  assert.equal(branded.title, 'Beta Desk')
  snapshot = { ...snapshot, brand: null }
  listener()
  assert.equal(branded.title, 'DS Bot')

  // A brand named like the host's own title is no longer mistaken for it.
  const odd = pageWith('DeepSeek Harness', 'DeepSeek Harness')
  installTitle(odd, Observer, { getSnapshot: () => ({ ...EMPTY_ROSTER }), subscribe: () => () => {} })
  assert.equal(odd.title, 'DeepSeek Harness')

  // No page meta (unbranded page, or a window without a host page): DS Bot right away.
  const plain = pageWith(null, 'DeepSeek Harness')
  installTitle(plain, Observer, { getSnapshot: () => ({ ...EMPTY_ROSTER }), subscribe: () => () => {} })
  assert.equal(plain.title, 'DS Bot')
})

test('a branded page names its brand for the client, an unbranded page is left as it was', () => {
  const page = '<link rel="manifest" href="./manifest.webmanifest" /><title>DeepSeek Harness</title>'
  assert.match(brandHtml(page, resolveBrand({ name: 'Acme Desk' })), /<title>Acme Desk<\/title><meta name="ds-bot-brand" content="Acme Desk">/)
  assert.match(brandHtml(page, resolveBrand({ name: 'A & "B"' })), /content="A &amp; &quot;B&quot;"/)
  assert.doesNotMatch(brandHtml(page, resolveBrand(undefined)), /ds-bot-brand/)
})

test('a changed brand reaches an open window without a new revision, and an unchanged one keeps its identity', () => {
  assert.ok(LIVE_ROSTER_FIELDS.some(field => field.key === 'brand' && field.mode === 'json' && field.fallback === null))
  const base = { brand: { name: 'Acme Desk', icon: false } }
  assert.deepEqual(diffLiveRosterFields({ brand: { name: 'Beta Desk', icon: false } }, base), { brand: { name: 'Beta Desk', icon: false } })
  assert.deepEqual(diffLiveRosterFields({ brand: { name: 'Acme Desk', icon: false } }, base), {})
  assert.deepEqual(diffLiveRosterFields({ brand: null }, base), { brand: null })
  assert.deepEqual(diffLiveRosterFields({}, base), {})
  const first = indexRoster({ bots: [], rooms: [], brand: { name: 'Acme Desk', icon: true } }, undefined)
  const again = indexRoster({ bots: [], rooms: [], brand: { name: 'Acme Desk', icon: true } }, first)
  assert.equal(again.brand, first.brand)
})

test('a long brand name shrinks with an ellipsis and keeps the sidebar buttons in the row', () => {
  const css = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  assert.match(css, /\.bt-brand\{[^}]*min-width:0;overflow:hidden\}/)
  assert.match(css, /\.bt-brand-name\{[^}]*min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/)
  const sidebar = readFileSync(new URL('../src/client/sidebar.js', import.meta.url), 'utf8')
  assert.match(sidebar, /className: 'bt-brand-name', title: name/)
})

test('a brand name counts characters, not code units, and refuses control and text-direction characters', () => {
  const log = collect()
  assert.equal(resolveBrand({ name: '\u{1F916}'.repeat(40) }, log.warn).name, '\u{1F916}'.repeat(40))
  assert.equal(resolveBrand({ name: '\u{1F468}\u200d\u{1F469}\u200d\u{1F467} Desk' }, log.warn).custom, true)
  assert.deepEqual(log.lines, [])
  const refused = ['\u{1F916}'.repeat(41), 'Acme\u202eDesk', 'Acme\u2066Desk', 'A\u200fB', 'A\u061cB', 'A\u0085B', 'A\u009fB', 'A\u0007B', 'A\u007fB']
  for (const name of refused) assert.equal(resolveBrand({ name }, log.warn).custom, false, JSON.stringify(name))
  assert.equal(log.lines.length, refused.length)
  assert.ok(log.lines.every(line => line.includes('control or text-direction characters')))
})

test('a PNG must decode: the image data has to be the scanlines the header promises', () => {
  const size = 256
  const { signature, ihdr, iend } = pngParts(size)
  const rows = pngParts(size).size
  const idatOf = data => chunk('IDAT', data)
  const badFilter = Buffer.alloc(rows)
  badFilter[0] = 9
  const badHeader = (depth, colour) => Buffer.concat([pngParts(size, size, { depth, colour }).signature, chunk('IHDR', (() => {
    const header = Buffer.alloc(13)
    header.writeUInt32BE(size, 0)
    header.writeUInt32BE(size, 4)
    header.set([depth, colour, 0, 0, 0], 8)
    return header
  })()), pngParts(size).idat, iend])
  const files = {
    'rgba.png': png(size),
    'rgb16.png': png(size, size, { depth: 16, colour: 2 }),
    'gray1.png': png(size, size, { depth: 1, colour: 0 }),
    'palette8.png': png(size, size, { depth: 8, colour: 3 }),
    'interlaced.png': png(size, size, { interlace: 1 }),
    'garbage.png': Buffer.concat([signature, ihdr, idatOf(Buffer.from('this is not a zlib stream')), iend]),
    'too-short.png': Buffer.concat([signature, ihdr, idatOf(deflateSync(Buffer.alloc(rows - 1))), iend]),
    'too-long.png': Buffer.concat([signature, ihdr, idatOf(deflateSync(Buffer.alloc(rows + 1))), iend]),
    'bomb.png': Buffer.concat([signature, ihdr, idatOf(deflateSync(Buffer.alloc(40_000_000))), iend]),
    'bad-filter.png': Buffer.concat([signature, ihdr, idatOf(deflateSync(badFilter)), iend]),
    'wrong-interlace-data.png': png(size, size, { interlace: 1, raw: Buffer.alloc(rows) }),
    'no-such-colour.png': badHeader(8, 5),
    'no-such-depth.png': badHeader(3, 6),
  }
  withFiles(files, (dir) => {
    const log = collect()
    for (const name of ['rgba.png', 'rgb16.png', 'gray1.png', 'palette8.png', 'interlaced.png']) assert.equal(readIcon(join(dir, name), log.warn)?.sizes, '256x256', name)
    assert.deepEqual(log.lines, [])
    const why = {}
    for (const name of ['garbage.png', 'too-short.png', 'too-long.png', 'bomb.png', 'bad-filter.png', 'wrong-interlace-data.png', 'no-such-colour.png', 'no-such-depth.png']) {
      const before = log.lines.length
      assert.equal(readIcon(join(dir, name), log.warn), null, name)
      assert.equal(log.lines.length, before + 1, name)
      why[name] = log.lines[before]
    }
    assert.match(why['garbage.png'], /cannot be decoded/)
    assert.match(why['too-short.png'], /wrong size/)
    assert.match(why['too-long.png'], /wrong size/)
    assert.match(why['bomb.png'], /cannot be decoded/)
    assert.match(why['bad-filter.png'], /filter that PNG does not have/)
    assert.match(why['wrong-interlace-data.png'], /wrong size/)
    assert.match(why['no-such-colour.png'], /colour type, bit depth or method/)
    assert.match(why['no-such-depth.png'], /colour type, bit depth or method/)
  })
})

test('an icon may be 2048 pixels wide at most, so decoding it stays small', () => {
  withFiles({ 'max.png': png(2048), 'over.png': png(2049) }, (dir) => {
    const log = collect()
    assert.equal(readIcon(join(dir, 'max.png'), log.warn).sizes, '2048x2048')
    assert.equal(readIcon(join(dir, 'over.png'), log.warn), null)
    assert.match(log.lines[0], /192 to 2048 pixels/)
  })
})

test('the icon is served under an address that carries a hash of the file, so a replaced icon is a new address', () => {
  withFiles({ 'one.png': png(512), 'two.png': png(512, 512, { raw: Buffer.alloc(rawSize(512, 512, 8, 6, 0), 0) }), 'three.png': png(256) }, (dir) => {
    const one = serve({ brand: { icon: join(dir, 'one.png') } })
    const same = serve({ brand: { icon: join(dir, 'two.png') } })
    const other = serve({ brand: { icon: join(dir, 'three.png') } })
    const token = one.rt.brandView().icon
    assert.match(token, /^[0-9a-f]{12}$/)
    assert.equal(same.rt.brandView().icon, token)
    assert.notEqual(other.rt.brandView().icon, token)
    assert.ok(one.routes.has(`/ds-bot/brand-${token}.png`))
    assert.ok(!one.routes.has(`/ds-bot/brand-${other.rt.brandView().icon}.png`))
    assert.equal(one.fetch(`/ds-bot/brand-${token}.png`).headers['Content-Type'], 'image/png')
    assert.equal(serve({ brand: { name: 'Acme Desk' } }).rt.brandView().icon, false)
    assert.ok(![...serve({ brand: { name: 'Acme Desk' } }).routes.keys()].some(path => path.includes('brand-')))
  })
})

test('Agent mode keeps only the Back button styles, so they must fit the custom icon too', () => {
  const sidebar = readFileSync(new URL('../src/client/sidebar.js', import.meta.url), 'utf8')
  const css = sidebar.slice(sidebar.indexOf('export const RETURN_CSS'))
  assert.match(css, /\.bt-return \.bt-mark-img\{width:100%;height:100%;border-radius:50%;corner-shape:round;object-fit:cover;display:block\}/)
  // DSH rounds every corner as a superellipse, so a circle has to say it is one.
  assert.match(css, /\.bt-return \.bt-mark\[data-shape=image\]\{overflow:hidden;border-radius:50%;corner-shape:round\}/)
  // DS Bot's own whale draws past its box and must not be cut to a circle.
  // Agent mode installs the tokens and the DSH overrides too, so none of them may clip it.
  const installed = css + ['styles.js', 'styles-dsh.js'].map(file => readFileSync(new URL(`../src/client/${file}`, import.meta.url), 'utf8')).join('')
  assert.doesNotMatch(installed, /\.bt-return \.bt-mark\s*\{[^}]*overflow\s*:\s*hidden/)
})

test('an indexed PNG needs its palette, a grey one must not have one, and a colour one may', () => {
  const size = 256
  const { signature, ihdr, idat, iend } = pngParts(size, size, { depth: 8, colour: 3 })
  const plte = entries => chunk('PLTE', Buffer.alloc(3 * entries))
  const grey = pngParts(size, size, { colour: 0, palette: Buffer.alloc(3) })
  const files = {
    'indexed.png': png(size, size, { depth: 8, colour: 3 }),
    'indexed-4bit.png': png(size, size, { depth: 4, colour: 3, palette: Buffer.alloc(3 * 16) }),
    'colour-with-palette.png': png(size, size, { colour: 2, depth: 8, palette: Buffer.alloc(3 * 8) }),
    'no-palette.png': Buffer.concat([signature, ihdr, idat, iend]),
    'palette-after-data.png': Buffer.concat([signature, ihdr, idat, plte(8), iend]),
    'two-palettes.png': Buffer.concat([signature, ihdr, plte(8), plte(8), idat, iend]),
    'too-many.png': png(size, size, { depth: 4, colour: 3, palette: Buffer.alloc(3 * 17) }),
    'not-whole-entries.png': png(size, size, { depth: 8, colour: 3, palette: Buffer.alloc(10) }),
    'empty-palette.png': png(size, size, { depth: 8, colour: 3, palette: Buffer.alloc(0) }),
    'grey-with-palette.png': Buffer.concat([grey.signature, grey.ihdr, grey.plte, grey.idat, grey.iend]),
  }
  withFiles(files, (dir) => {
    const log = collect()
    for (const name of ['indexed.png', 'indexed-4bit.png', 'colour-with-palette.png']) assert.equal(readIcon(join(dir, name), log.warn)?.sizes, '256x256', name)
    assert.deepEqual(log.lines, [])
    const why = {}
    for (const name of ['no-palette.png', 'palette-after-data.png', 'two-palettes.png', 'too-many.png', 'not-whole-entries.png', 'empty-palette.png', 'grey-with-palette.png']) {
      const before = log.lines.length
      assert.equal(readIcon(join(dir, name), log.warn), null, name)
      assert.equal(log.lines.length, before + 1, name)
      why[name] = log.lines[before]
    }
    assert.match(why['no-palette.png'], /without a palette/)
    assert.match(why['palette-after-data.png'], /palette after its image data/)
    assert.match(why['two-palettes.png'], /two palettes/)
    assert.match(why['too-many.png'], /palette of a size that PNG does not allow/)
    assert.match(why['not-whole-entries.png'], /palette of a size that PNG does not allow/)
    assert.match(why['empty-palette.png'], /palette of a size that PNG does not allow/)
    assert.match(why['grey-with-palette.png'], /grey picture cannot have/)
  })
})

test('before the first state answer the sidebar name and the Back button use the name the page was served with', () => {
  const page = name => ({ head: { querySelector: selector => selector.startsWith('meta') && name !== null ? { getAttribute: () => name } : null } })
  assert.equal(servedName(page('Acme Desk')), 'Acme Desk')
  assert.equal(servedName(page(null)), 'DS Bot')
  assert.equal(servedName(page('')), 'DS Bot')
  assert.equal(servedName(undefined), 'DS Bot')
  assert.equal(shownName({ ready: false, brand: null }, page('Acme Desk')), 'Acme Desk')
  assert.equal(shownName({ ready: false, brand: null }, page(null)), 'DS Bot')
  assert.equal(shownName({ ready: true, brand: { name: 'Beta Desk', icon: false } }, page('Acme Desk')), 'Beta Desk')
  assert.equal(shownName({ ready: true, brand: null }, page('Acme Desk')), 'DS Bot')
  assert.equal(shownName(undefined, page('Acme Desk')), 'DS Bot')
  const sidebar = readFileSync(new URL('../src/client/sidebar.js', import.meta.url), 'utf8')
  assert.match(sidebar, /\(useRoster \?\? useNoRoster\)\(value => shownName\(value\)\)/)
  assert.match(sidebar, /const name = useRoster\(value => shownName\(value\)\)/)
})

test('the brand slots and the Back button render the profile brand, and DS Bot without one', async (t) => {
  // The sidebar imports JSX components, so it is bundled the way the client is.
  const { outputFiles } = await build({
    stdin: { contents: "export { BrandMark, BrandName, BotReturn } from './src/client/sidebar.js'", resolveDir: fileURLToPath(new URL('..', import.meta.url)), sourcefile: 'brand-slots.js' },
    bundle: true, write: false, format: 'cjs', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
    external: ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/*'],
  })
  const load = createRequire(import.meta.url)
  const host = new Proxy({}, { get: (_, key) => (key === '__esModule' ? true : () => null) })
  const slots = { exports: {} }
  new Function('require', 'module', 'exports', outputFiles[0].text)(id => (id.startsWith('@deepseek-ai/') ? host : load(id)), slots, slots.exports)
  const { BrandMark, BrandName, BotReturn } = slots.exports

  const before = globalThis.document
  globalThis.document = { baseURI: 'http://host/app/', head: { querySelector: () => null } }
  t.after(() => { globalThis.document = before })
  const views = brand => ({ useRoster: select => select({ ready: true, brand }), useSurface: select => select({ mode: 'agent' }), actions: {}, wide: true })
  const render = (component, props) => renderToStaticMarkup(createElement(component, props))

  const branded = views({ name: 'Acme Desk', icon: 'a1b2c3d4e5f6' })
  assert.match(render(BrandName, branded), />Acme Desk</)
  assert.match(render(BrandMark, branded), /data-shape="image".*src="http:\/\/host\/app\/ds-bot\/brand-a1b2c3d4e5f6\.png"/)
  assert.match(render(BotReturn, branded), /aria-label="Back to Acme Desk".*data-shape="image".*brand-a1b2c3d4e5f6\.png/)

  const plain = views(null)
  assert.match(render(BrandName, plain), />DS Bot</)
  assert.doesNotMatch(render(BrandMark, plain), /data-shape="image"/)
  assert.match(render(BotReturn, plain), /aria-label="Back to DS Bot"/)
  assert.doesNotMatch(render(BotReturn, plain), /data-shape="image"/)
  assert.match(render(BrandName, {}), />DS Bot</)
})
