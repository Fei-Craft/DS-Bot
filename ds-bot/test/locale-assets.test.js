import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { LOCALE_ASSETS_ROUTE, LOCALE_CHUNK_KEYS, localeAssetFile } from '../src/shared/locale-assets.js'
import { LOCALE_ASSETS_DIR, createLocaleAssetRoute, install } from '../src/host/locale-assets.js'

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

    const res304 = await route.fetch(new Request(`http://127.0.0.1/${LOCALE_ASSETS_ROUTE}/${file}`, {
      headers: { 'if-none-match': etag },
    }))
    assert.equal(res304.status, 304)
  }

  const missingRoute = createLocaleAssetRoute('missing', new URL('../../assets/locales/nonexistent.js', import.meta.url))
  const res404 = await missingRoute.fetch(new Request(`http://127.0.0.1/${LOCALE_ASSETS_ROUTE}/missing.js`))
  assert.equal(res404.status, 404)
})
