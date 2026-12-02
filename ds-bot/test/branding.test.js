import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandHtml, install, readIcon, resolveBrand } from '../src/host/branding.js'
import { brandLook, brandNameOf, installTitle } from '../src/client/branding.js'
import { noticeText } from '../src/client/notify.js'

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

// A PNG header with the given size: the host reads only the signature and the IHDR size.
const png = (width, height = width) => {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'latin1')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}
const SVG = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>'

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

test('an icon is read once from a file, by content, and must be a square PNG or a plain SVG', () => {
  withFiles({ 'ok.png': png(512), 'ok.svg': SVG, 'wide.png': png(512, 256), 'tiny.png': png(64), 'text.png': 'not an image', 'big.png': Buffer.concat([png(512), Buffer.alloc(600 * 1024)]),
    'script.svg': SVG.replace('<rect', '<script>alert(1)</script><rect'), 'handler.svg': SVG.replace('<rect', '<rect onload="x()"'), 'link.svg': SVG.replace('<rect', '<a href="javascript:x()"><rect') }, (dir) => {
    const log = collect()
    const png512 = readIcon(join(dir, 'ok.png'), log.warn)
    assert.deepEqual([png512.type, png512.sizes], ['image/png', '512x512'])
    const svg = readIcon(join(dir, 'ok.svg'), log.warn)
    assert.deepEqual([svg.type, svg.sizes], ['image/svg+xml', 'any'])
    assert.deepEqual(log.lines, [])
    for (const bad of ['wide.png', 'tiny.png', 'text.png', 'big.png', 'script.svg', 'handler.svg', 'link.svg', 'missing.png']) {
      assert.equal(readIcon(join(dir, bad), log.warn), null, bad)
    }
    assert.equal(log.lines.length, 8)
    assert.ok(log.lines.every(line => line.includes('keeping the default icon')))
    assert.equal(readIcon(dir, log.warn), null)
    for (const path of ['ok.png', './ok.png', '../ok.png', '', 'a\0b', 5, null]) assert.equal(readIcon(path, log.warn), null, String(path))
  })
})

test('a symlink to an image is followed to the image, and one to a folder is refused', () => {
  withFiles({ 'real.png': png(256) }, (dir) => {
    mkdirSync(join(dir, 'folder'))
    symlinkSync(join(dir, 'real.png'), join(dir, 'link.png'))
    symlinkSync(join(dir, 'folder'), join(dir, 'dirlink.png'))
    assert.equal(readIcon(join(dir, 'link.png'), () => {}).sizes, '256x256')
    assert.equal(readIcon(join(dir, 'dirlink.png'), () => {}), null)
  })
})

test('a brand icon is served on every icon route with its own type and a locked-down policy', () => {
  withFiles({ 'logo.png': png(512), 'logo.svg': SVG }, (dir) => {
    const { rt, routes, fetch } = serve({ brand: { name: 'Acme Desk', icon: join(dir, 'logo.png') } })
    assert.deepEqual(rt.brandView(), { name: 'Acme Desk', icon: true })
    assert.equal(routes.size, 6)
    for (const path of ['/ds-bot/icon.svg', '/ds-bot/apple-touch-icon.png', '/ds-bot/icon-192.png', '/ds-bot/icon-512.png', '/ds-bot/icon-maskable-512.png']) {
      const { headers, body } = fetch(path)
      assert.equal(headers['Content-Type'], 'image/png', path)
      assert.equal(headers['X-Content-Type-Options'], 'nosniff', path)
      assert.match(headers['Content-Security-Policy'], /sandbox/)
      assert.equal(body.length, 33)
    }
    const manifest = JSON.parse(fetch('/ds-bot/manifest.webmanifest').body)
    assert.deepEqual(manifest.icons, [{ src: './icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }])

    const vector = serve({ brand: { icon: join(dir, 'logo.svg') } })
    assert.deepEqual(vector.rt.brandView(), { name: 'DS Bot', icon: true })
    assert.equal(vector.fetch('/ds-bot/icon.svg').headers['Content-Type'], 'image/svg+xml')
    assert.deepEqual(JSON.parse(vector.fetch('/ds-bot/manifest.webmanifest').body).icons, [{ src: './icon-512.png', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }])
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
  assert.deepEqual(brandLook(look, { name: 'Acme', icon: true }, 'http://host/app/'), { ...look, image: 'http://host/app/ds-bot/icon-512.png' })
  assert.equal(brandLook(look, { name: 'Acme', icon: true }, undefined), look)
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
