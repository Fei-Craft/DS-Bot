import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { LOCALE_ASSETS_ROUTE, LOCALE_CHUNK_KEYS, LOCALE_GLOBAL_KEY, localeAssetFile } from '../src/shared/locale-assets.js'
import { LOCALE_ASSETS_DIR, createLocaleAssetRoute, install } from '../src/host/locale-assets.js'
import { loadPluginLocaleChunk, resolveLocaleUrl } from '../src/client/locales/plugin-loader.js'

test('locale-assets serves /api/bot/locales/<lang>.js with JS content-type, ETag 304, and 404 for missing files', async () => {
  const routes = new Map()
  const ctx = {
    effect: fn => fn(),
    connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => {} } } },
  }
  install({ ctx })
  assert.equal(routes.size, LOCALE_CHUNK_KEYS.length)

  for (const chunkKey of LOCALE_CHUNK_KEYS) {
    const file = localeAssetFile(chunkKey)
    const route = routes.get(`/${LOCALE_ASSETS_ROUTE}/${file}`)
    assert.ok(route, `route registered for ${file}`)
    assert.deepEqual(route.methods, ['GET'])

    const committed = readFileSync(new URL(file, LOCALE_ASSETS_DIR), 'utf8').replace(/\r\n/g, '\n')
    const res = await route.fetch(new Request(`http://127.0.0.1/${LOCALE_ASSETS_ROUTE}/${file}`))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/javascript; charset=utf-8')
    assert.equal(res.headers.get('cache-control'), 'no-cache')
    const etag = res.headers.get('etag')
    assert.ok(etag, `etag present for ${file}`)
    assert.equal((await res.text()).replace(/\r\n/g, '\n'), committed)

    for (const inm of [etag, `W/${etag}`, `"other", W/${etag}`, `"other", ${etag}`, '*']) {
      const res304 = await route.fetch(new Request(`http://127.0.0.1/${LOCALE_ASSETS_ROUTE}/${file}`, {
        headers: { 'if-none-match': inm },
      }))
      assert.equal(res304.status, 304, `If-None-Match: ${inm} should return 304`)
    }

    const resMismatch = await route.fetch(new Request(`http://127.0.0.1/${LOCALE_ASSETS_ROUTE}/${file}`, {
      headers: { 'if-none-match': '"different-etag"' },
    }))
    assert.equal(resMismatch.status, 200)
  }

  const missingRoute = createLocaleAssetRoute('missing', new URL('../../assets/locales/nonexistent.js', import.meta.url))
  const res404 = await missingRoute.fetch(new Request(`http://127.0.0.1/${LOCALE_ASSETS_ROUTE}/missing.js`))
  assert.equal(res404.status, 404)

  // If stat() succeeds (e.g. directory) but readFile() fails, return 404 instead of throwing.
  const unreadableRoute = createLocaleAssetRoute('dir', LOCALE_ASSETS_DIR)
  const resUnreadable = await unreadableRoute.fetch(new Request(`http://127.0.0.1/${LOCALE_ASSETS_ROUTE}/dir.js`))
  assert.equal(resUnreadable.status, 404)
})

test('plugin-loader resolves locale URLs relative to document.baseURI (matching rich-lazy-plugin)', () => {
  const prevDoc = globalThis.document
  try {
    globalThis.document = { baseURI: 'https://host.example/' }
    assert.equal(resolveLocaleUrl('zh'), 'https://host.example/api/bot/locales/zh.js')
    assert.equal(resolveLocaleUrl('zh', 2), 'https://host.example/api/bot/locales/zh.js?retry=2')

    globalThis.document = { baseURI: 'https://host.example/dsh/' }
    assert.equal(resolveLocaleUrl('ja'), 'https://host.example/dsh/api/bot/locales/ja.js')

    delete globalThis.document
    assert.equal(resolveLocaleUrl('fr'), '/api/bot/locales/fr.js')
    assert.equal(resolveLocaleUrl('fr', 1), '/api/bot/locales/fr.js?retry=1')
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})

test('plugin-loader times out stalled script loads, cleans up, and allows subsequent retry', async () => {
  const prevDoc = globalThis.document
  const prevLocales = globalThis[LOCALE_GLOBAL_KEY]
  try {
    delete globalThis[LOCALE_GLOBAL_KEY]
    const scripts = []
    let removedCount = 0
    globalThis.document = {
      baseURI: 'http://127.0.0.1:4123/',
      createElement: () => ({
        src: '',
        async: false,
        onload: null,
        onerror: null,
        remove() { removedCount += 1 },
      }),
      head: {
        appendChild(node) { scripts.push(node) },
      },
    }

    // First attempt stalls (neither onload nor onerror fires) and rejects after timeoutMs.
    await assert.rejects(
      () => loadPluginLocaleChunk('ko', 0, { timeoutMs: 25 }),
      /Timed out loading api\/bot\/locales\/ko\.js/,
    )
    assert.equal(scripts.length, 1)
    assert.equal(scripts[0].src, 'http://127.0.0.1:4123/api/bot/locales/ko.js')
    assert.equal(removedCount, 1)
    assert.equal(scripts[0].onload, null)
    assert.equal(scripts[0].onerror, null)

    // Subsequent retry succeeds cleanly after in-flight state was cleared.
    const retryPromise = loadPluginLocaleChunk('ko', 1, { timeoutMs: 200 })
    assert.equal(scripts.length, 2)
    assert.equal(scripts[1].src, 'http://127.0.0.1:4123/api/bot/locales/ko.js?retry=1')
    globalThis[LOCALE_GLOBAL_KEY] = { ko: { KO: { Settings: '설정' } } }
    scripts[1].onload()
    const mod = await retryPromise
    assert.deepEqual(mod, { KO: { Settings: '설정' } })
    assert.equal(removedCount, 2)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevLocales === undefined) delete globalThis[LOCALE_GLOBAL_KEY]
    else globalThis[LOCALE_GLOBAL_KEY] = prevLocales
  }
})

test('plugin-loader does not cache rejected promises when appendChild settles or throws synchronously', async () => {
  const prevDoc = globalThis.document
  const prevLocales = globalThis[LOCALE_GLOBAL_KEY]
  try {
    delete globalThis[LOCALE_GLOBAL_KEY]
    const scripts = []
    let mode = 'sync-error'
    globalThis.document = {
      baseURI: 'http://127.0.0.1:4123/',
      createElement: () => ({
        src: '',
        async: false,
        onload: null,
        onerror: null,
        remove() {},
      }),
      head: {
        appendChild(node) {
          scripts.push(node)
          if (mode === 'sync-error') {
            node.onerror?.()
          } else if (mode === 'sync-load-missing') {
            node.onload?.()
          } else if (mode === 'sync-throw') {
            throw new Error('appendChild failed synchronously')
          } else if (mode === 'sync-load-ok') {
            globalThis[LOCALE_GLOBAL_KEY] = { de: { DE: { Settings: 'Einstellungen' } } }
            node.onload?.()
          }
        },
      },
    }

    await assert.rejects(
      () => loadPluginLocaleChunk('de', 0, { timeoutMs: 200 }),
      /Failed to load api\/bot\/locales\/de\.js/,
    )

    mode = 'sync-load-missing'
    await assert.rejects(
      () => loadPluginLocaleChunk('de', 1, { timeoutMs: 200 }),
      /did not register its exports/,
    )

    mode = 'sync-throw'
    await assert.rejects(
      () => loadPluginLocaleChunk('de', 2, { timeoutMs: 200 }),
      /appendChild failed synchronously/,
    )

    mode = 'sync-load-ok'
    const mod = await loadPluginLocaleChunk('de', 3, { timeoutMs: 200 })
    assert.deepEqual(mod, { DE: { Settings: 'Einstellungen' } })
    assert.equal(scripts.length, 4)
    assert.equal(scripts[3].src, 'http://127.0.0.1:4123/api/bot/locales/de.js?retry=3')
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevLocales === undefined) delete globalThis[LOCALE_GLOBAL_KEY]
    else globalThis[LOCALE_GLOBAL_KEY] = prevLocales
  }
})
