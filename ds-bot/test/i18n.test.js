import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { DICTIONARY, LANGUAGES, dateLocale, ensureLocale, hostText, installLocale, isLocaleLoaded, language, loadAllLocales, localAgentHostText, t } from '../src/client/i18n.js'
import * as i18nMod from '../src/client/i18n.js'
import { HOST_ERRORS } from '../src/client/locales/zh.js'
import { DSH_JA, HOST_ERRORS_JA } from '../src/client/locales/ja.js'
import { DSH_KO, HOST_ERRORS_KO } from '../src/client/locales/ko.js'
import { DSH_ES, HOST_ERRORS_ES } from '../src/client/locales/es.js'
import { DSH_FR, HOST_ERRORS_FR } from '../src/client/locales/fr.js'
import { DSH_DE, HOST_ERRORS_DE } from '../src/client/locales/de.js'

function fakeLocale(initial = 'zh') {
  let active = initial
  const dicts = new Map()
  const listeners = new Set()
  const catalog = [{ id: 'zh', label: '中文', fallback: 'en' }, { id: 'en', label: 'English' }]
  const publish = () => { for (const fn of listeners) fn() }
  return {
    dicts,
    setActive: (next) => { active = next; publish() },
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    addLanguage: (def) => {
      catalog.push(def)
      publish()
      return () => {
        const idx = catalog.indexOf(def)
        if (idx >= 0) catalog.splice(idx, 1)
        publish()
      }
    },
    register: (ns, localeOrMap, dict) => {
      const pairs = typeof localeOrMap === 'string' ? [[localeOrMap, dict]] : Object.entries(localeOrMap ?? {})
      if (!dicts.has(ns)) dicts.set(ns, new Map())
      const map = dicts.get(ns)
      for (const [loc] of pairs) {
        if (map.has(loc.toLowerCase())) throw new Error(`locale namespace "${ns}" already has locale "${loc}"`)
      }
      for (const [loc, d] of pairs) {
        map.set(loc.toLowerCase(), d)
      }
      publish()
      return () => {
        for (const [loc] of pairs) map.delete(loc.toLowerCase())
        if (map.size === 0) dicts.delete(ns)
        publish()
      }
    },
    bind: ns => (key, params) => {
      const text = (active !== 'en' ? dicts.get(ns)?.get(active.toLowerCase())?.[key] : undefined) ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active, locales: catalog }),
  }
}

test('i18n starts English-only and loads non-English locales dynamically on demand', async () => {
  assert.deepEqual(Object.keys(DICTIONARY), [])
  assert.equal(isLocaleLoaded('en'), true)
  for (const loc of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
    assert.equal(isLocaleLoaded(loc), false, `${loc} should not be eagerly loaded`)
  }
  const mock = fakeLocale('en')
  const off = installLocale(mock)
  try {
    assert.equal(t('Settings'), 'Settings')
    assert.equal(isLocaleLoaded('ja'), false)
    mock.setActive('ja')
    await ensureLocale('ja')
    assert.equal(isLocaleLoaded('ja'), true)
    assert.equal(isLocaleLoaded('zh'), false)
    assert.equal(isLocaleLoaded('de'), false)
    assert.notEqual(t('Settings'), 'Settings')
    assert.equal(dateLocale(), 'ja-JP')
  } finally {
    off()
  }
  await loadAllLocales()
  for (const loc of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
    assert.equal(isLocaleLoaded(loc), true)
    assert.ok(Object.hasOwn(DICTIONARY[loc] ?? {}, 'Reload window'), `${loc} must include Reload window translation`)
    assert.ok(Object.hasOwn(DICTIONARY[loc] ?? {}, 'Start page'), `${loc} must include Start page translation`)
    assert.ok(Object.hasOwn(DICTIONARY[loc] ?? {}, 'Reload window?'), `${loc} must include Reload window? translation`)
    assert.ok(Object.hasOwn(DICTIONARY[loc] ?? {}, 'Unsent attachments will be removed.'), `${loc} must include Unsent attachments will be removed. translation`)
    for (const key of [
      'Update existing secret',
      'Replaces saved key · {scope}',
      'Updated {name}',
      '{bot} asked to update {name}',
      'Asks to update the secret {name}',
    ]) {
      assert.ok(Object.hasOwn(DICTIONARY[loc] ?? {}, key), `${loc} must include "${key}" translation`)
    }
  }
})

test('ensureLocale retries transient failures with incrementing ?retry=N busting and recovers on switch or window focus (B3)', async () => {
  assert.equal(typeof i18nMod.setLocaleTestHooks, 'function', 'i18n should expose test hook for locale chunk retry verification')
  const calls = []
  let failUntil = 2 // First 2 attempts fail (0 and 1), 3rd (attempt 2, ?retry=2) succeeds during auto-retry.
  const fakeWindowListeners = new Map()
  const prevWindow = globalThis.window
  globalThis.window = {
    addEventListener(type, fn) {
      if (!fakeWindowListeners.has(type)) fakeWindowListeners.set(type, new Set())
      fakeWindowListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { fakeWindowListeners.get(type)?.delete(fn) },
  }
  const origErr = console.error
  console.error = () => {}
  i18nMod.setLocaleTestHooks({
    resetLangs: ['de', 'fr'],
    retryDelayMs: 5,
    importChunk: async (chunkKey, _defaultImport, attempt, bustedUrl) => {
      calls.push({ chunkKey, attempt, bustedUrl })
      if (calls.length <= failUntil) {
        throw new Error(`Failed to fetch dynamically imported module: http://127.0.0.1:4123/assets/${chunkKey}-abc.js`)
      }
      if (chunkKey === 'de') {
        const mod = await import('../src/client/locales/de.js')
        return mod
      }
      const mod = await import('../src/client/locales/fr.js')
      return mod
    },
  })
  try {
    // 1. Auto-retry recovers on ?retry=2 within the same ensureLocale call.
    await ensureLocale('de')
    assert.equal(isLocaleLoaded('de'), true)
    assert.deepEqual(calls.map(c => [c.chunkKey, c.attempt, c.bustedUrl]), [
      ['de', 0, null],
      ['de', 1, 'http://127.0.0.1:4123/assets/de-abc.js?retry=1'],
      ['de', 2, 'http://127.0.0.1:4123/assets/de-abc.js?retry=2'],
    ])

    // 2. When all auto-retries exhaust, onError is called, and window focus retries with ?retry=3 and recovers.
    calls.length = 0
    failUntil = 3 // Attempts 0, 1, 2 fail -> error reported; attempt 3 on focus succeeds.
    const errors = []
    const mock = fakeLocale('fr')
    const off = installLocale(mock, { onError: (lang, err) => errors.push([lang, err]) })
    try {
      await new Promise(r => setTimeout(r, 60))
      assert.equal(isLocaleLoaded('fr'), false)
      assert.equal(errors.length, 1, 'final exhausted failure must report diagnostic error')
      assert.equal(errors[0][0], 'fr')
      assert.equal(calls.length, 3)

      // Trigger window focus -> retries with ?retry=3 and recovers.
      for (const fn of fakeWindowListeners.get('focus') ?? []) fn()
      await new Promise(r => setTimeout(r, 40))
      assert.equal(isLocaleLoaded('fr'), true, 'window focus must retry unloaded active locale with ?retry=3')
      assert.equal(calls.at(-1).attempt, 3)
      assert.equal(calls.at(-1).bustedUrl, 'http://127.0.0.1:4123/assets/fr-abc.js?retry=3')
    } finally {
      off()
    }
  } finally {
    i18nMod.setLocaleTestHooks(null)
    console.error = origErr
    globalThis.window = prevWindow
  }
})

test('ensureLocale does not collide zh with zh-tw/zh-tw-runtime chunks, rejects invalid packs, and resets retry state on success', async () => {
  const prevPerf = globalThis.performance
  let perfEntries = [
    { name: 'http://127.0.0.1:4123/assets/zh-tw-runtime-AbCd1234.js' },
    { name: 'http://127.0.0.1:4123/assets/zh-tw-EfGh5678.js' },
    { name: 'http://127.0.0.1:4123/assets/zh-tw.js' },
  ]
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { getEntriesByType: (type) => (type === 'resource' ? perfEntries : []) },
  })
  const calls = []
  try {
    // 1. Transient failure for `zh` with no URL in error message must not pick up `zh-tw` or `zh-tw-runtime` from performance entries.
    let zhFailCount = 1
    i18nMod.setLocaleTestHooks({
      resetLangs: ['zh', 'zh-TW'],
      retryDelayMs: 5,
      importChunk: async (chunkKey, defaultImport, attempt, bustedUrl) => {
        calls.push({ chunkKey, attempt, bustedUrl })
        if (chunkKey === 'zh' && zhFailCount > 0) {
          zhFailCount -= 1
          throw new TypeError('Failed to fetch dynamically imported module')
        }
        return defaultImport()
      },
    })
    await ensureLocale('zh')
    assert.equal(isLocaleLoaded('zh'), true)
    assert.deepEqual(calls, [
      { chunkKey: 'zh', attempt: 0, bustedUrl: null },
      { chunkKey: 'zh', attempt: 1, bustedUrl: null },
    ])

    // 2. Transient failure for `zh-TW` when only `zh-tw-runtime-*` is in performance entries must not pick up `zh-tw-runtime`.
    calls.length = 0
    perfEntries = [
      { name: 'http://127.0.0.1:4123/assets/zh-tw-runtime-AbCd1234.js' },
      { name: 'http://127.0.0.1:4123/assets/zh-tw-runtime.js' },
    ]
    let twFailCount = 1
    i18nMod.setLocaleTestHooks({
      resetLangs: ['zh-TW'],
      retryDelayMs: 5,
      importChunk: async (chunkKey, defaultImport, attempt, bustedUrl) => {
        calls.push({ chunkKey, attempt, bustedUrl })
        if (chunkKey === 'zh-tw' && twFailCount > 0) {
          twFailCount -= 1
          throw new TypeError('Failed to fetch dynamically imported module')
        }
        return defaultImport()
      },
    })
    await ensureLocale('zh-TW')
    assert.equal(isLocaleLoaded('zh-TW'), true)
    assert.deepEqual(calls, [
      { chunkKey: 'zh-tw', attempt: 0, bustedUrl: null },
      { chunkKey: 'zh-tw', attempt: 1, bustedUrl: null },
    ])

    // 3. When the real `zh-tw-<hash>.js` chunk IS present alongside `zh-tw-runtime-<hash>.js`, `zh-tw` matches only its own chunk.
    calls.length = 0
    perfEntries = [
      { name: 'http://127.0.0.1:4123/assets/zh-tw-EfGh5678.js' },
      { name: 'http://127.0.0.1:4123/assets/zh-tw-runtime-AbCd1234.js' },
    ]
    twFailCount = 1
    i18nMod.setLocaleTestHooks({
      resetLangs: ['zh-TW'],
      retryDelayMs: 5,
      importChunk: async (chunkKey, defaultImport, attempt, bustedUrl) => {
        calls.push({ chunkKey, attempt, bustedUrl })
        if (chunkKey === 'zh-tw' && twFailCount > 0) {
          twFailCount -= 1
          throw new TypeError('Failed to fetch dynamically imported module')
        }
        return defaultImport()
      },
    })
    await ensureLocale('zh-TW')
    assert.equal(isLocaleLoaded('zh-TW'), true)
    assert.deepEqual(calls, [
      { chunkKey: 'zh-tw', attempt: 0, bustedUrl: null },
      { chunkKey: 'zh-tw', attempt: 1, bustedUrl: 'http://127.0.0.1:4123/assets/zh-tw-EfGh5678.js?retry=1' },
    ])

    // 3b. If a same-prefix non-dictionary chunk (e.g. client/locales/zh-tw.js shim) is matched from
    // performance entries on retry, reject that URL and fall back to defaultImport() without poisoning later retries.
    calls.length = 0
    perfEntries = [
      { name: 'http://127.0.0.1:4123/assets/zh-tw-EfGh5678.js' },
      { name: 'http://127.0.0.1:4123/assets/zh-tw-Shim0001.js' },
    ]
    twFailCount = 1
    let fallbackFailsOnce = true
    i18nMod.setLocaleTestHooks({
      resetLangs: ['zh-TW'],
      retryDelayMs: 5,
      importChunk: async (chunkKey, defaultImport, attempt, bustedUrl) => {
        calls.push({ chunkKey, attempt, bustedUrl })
        if (chunkKey === 'zh-tw' && twFailCount > 0) {
          twFailCount -= 1
          throw new TypeError('Failed to fetch dynamically imported module')
        }
        if (bustedUrl?.includes('zh-tw-Shim0001.js')) {
          return {} // Shim chunk has no ZH_TW export
        }
        if (bustedUrl === null && fallbackFailsOnce) {
          fallbackFailsOnce = false
          throw new TypeError('Failed to fetch dynamically imported module')
        }
        return defaultImport()
      },
    })
    await ensureLocale('zh-TW')
    assert.equal(isLocaleLoaded('zh-TW'), true)
    assert.deepEqual(calls, [
      { chunkKey: 'zh-tw', attempt: 0, bustedUrl: null },
      { chunkKey: 'zh-tw', attempt: 1, bustedUrl: 'http://127.0.0.1:4123/assets/zh-tw-Shim0001.js?retry=1' },
      { chunkKey: 'zh-tw', attempt: 1, bustedUrl: null },
      { chunkKey: 'zh-tw', attempt: 2, bustedUrl: 'http://127.0.0.1:4123/assets/zh-tw-EfGh5678.js?retry=2' },
    ])

    // 3b. When zh-tw entry retries keep failing because a static sub-chunk (`zh-tw-runtime` or `zh`)
    // was negatively cached, the final retry attempt recovers by independently cache-busting the
    // dependency-free leaf chunks `zh` and `zh-tw-runtime`.
    calls.length = 0
    perfEntries = [
      { name: 'http://127.0.0.1:4123/assets/zh-AbCd1234.js' },
      { name: 'http://127.0.0.1:4123/assets/zh-tw-runtime-XyZ98765.js' },
      { name: 'http://127.0.0.1:4123/assets/zh-tw-EfGh5678.js' },
    ]
    i18nMod.setLocaleTestHooks({
      resetLangs: ['zh', 'zh-TW'],
      retryDelayMs: 1,
      retries: 2,
      importChunk: async (chunkKey, defaultImport, attempt, bustedUrl) => {
        calls.push({ chunkKey, attempt, bustedUrl })
        if (chunkKey === 'zh-tw') {
          throw new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:4123/assets/zh-tw-runtime-XyZ98765.js')
        }
        return defaultImport()
      },
    })
    await ensureLocale('zh-TW')
    assert.equal(isLocaleLoaded('zh-TW'), true)
    assert.equal(DICTIONARY['zh-TW']?.['Settings'], '設定')
    assert.equal(DICTIONARY['zh-TW']?.['Revoke'], '撤銷')
    assert.deepEqual(calls, [
      { chunkKey: 'zh-tw', attempt: 0, bustedUrl: null },
      { chunkKey: 'zh-tw', attempt: 1, bustedUrl: 'http://127.0.0.1:4123/assets/zh-tw-EfGh5678.js?retry=1' },
      { chunkKey: 'zh-tw', attempt: 2, bustedUrl: 'http://127.0.0.1:4123/assets/zh-tw-EfGh5678.js?retry=2' },
      { chunkKey: 'zh', attempt: 2, bustedUrl: 'http://127.0.0.1:4123/assets/zh-AbCd1234.js?retry=2' },
      { chunkKey: 'zh-tw-runtime', attempt: 2, bustedUrl: 'http://127.0.0.1:4123/assets/zh-tw-runtime-XyZ98765.js?retry=2' },
    ])

    // 3c. After zh-TW succeeds via leaf fallback, stale `zh` retry URLs recorded during zh-TW
    // retries are cleared so a subsequent standalone `zh` load does not reuse them.
    calls.length = 0
    perfEntries = []
    let failZhOnce = true
    i18nMod.setLocaleTestHooks({
      resetLangs: ['zh', 'zh-TW'],
      retryDelayMs: 1,
      retries: 2,
      importChunk: async (chunkKey, defaultImport, attempt, bustedUrl) => {
        calls.push({ chunkKey, attempt, bustedUrl })
        if (chunkKey === 'zh-tw') {
          throw new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:4123/assets/zh-StaleOld1.js')
        }
        if (chunkKey === 'zh' && bustedUrl === 'http://127.0.0.1:4123/assets/zh-StaleOld1.js?retry=2') {
          return {}
        }
        return defaultImport()
      },
    })
    await ensureLocale('zh-TW')
    assert.equal(isLocaleLoaded('zh-TW'), true)
    calls.length = 0
    i18nMod.setLocaleTestHooks({
      retryDelayMs: 1,
      retries: 1,
      importChunk: async (chunkKey, defaultImport, attempt, bustedUrl) => {
        calls.push({ chunkKey, attempt, bustedUrl })
        if (chunkKey === 'zh' && failZhOnce) {
          failZhOnce = false
          throw new TypeError('transient network error')
        }
        return defaultImport()
      },
    })
    await ensureLocale('zh')
    assert.equal(isLocaleLoaded('zh'), true)
    assert.deepEqual(calls, [
      { chunkKey: 'zh', attempt: 0, bustedUrl: null },
      { chunkKey: 'zh', attempt: 1, bustedUrl: null },
    ])

    // 4. A resolved chunk missing its expected dictionary export must throw and retry instead of silently succeeding.
    calls.length = 0
    let returnBadMod = true
    i18nMod.setLocaleTestHooks({
      resetLangs: ['zh'],
      retryDelayMs: 5,
      importChunk: async (chunkKey, defaultImport, attempt, bustedUrl) => {
        calls.push({ chunkKey, attempt, bustedUrl })
        if (returnBadMod) {
          returnBadMod = false
          return {}
        }
        return defaultImport()
      },
    })
    await ensureLocale('zh')
    assert.equal(isLocaleLoaded('zh'), true)
    assert.equal(calls.length, 2, 'invalid pack without dict must trigger a retry')

    // Exhausting retries on invalid packs must reject instead of resolving unloaded.
    i18nMod.setLocaleTestHooks({
      resetLangs: ['zh'],
      retryDelayMs: 1,
      retries: 1,
      importChunk: async () => ({}),
    })
    await assert.rejects(() => ensureLocale('zh'), /did not export a valid dictionary/)
    assert.equal(isLocaleLoaded('zh'), false)
  } finally {
    i18nMod.setLocaleTestHooks(null)
    Object.defineProperty(globalThis, 'performance', { configurable: true, value: prevPerf })
    await loadAllLocales()
  }
})

test('every literal the client translates has an entry in all supported locales', async () => {
  await loadAllLocales()
  const roots = [
    { label: 'client', dir: new URL('../src/client/', import.meta.url), skip: name => name.startsWith('locales/') },
    { label: 'shared', dir: new URL('../src/shared/', import.meta.url), skip: name => name.startsWith('locales/') },
    { label: 'app-ui', dir: new URL('../../app/ui/src/', import.meta.url), skip: () => false },
  ]
  const missing = []
  const locales = ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']
  for (const { label, dir, skip } of roots) {
    let entries
    try { entries = readdirSync(dir, { recursive: true }) } catch { continue }
    for (const raw of entries) {
      const name = String(raw).replaceAll('\\', '/')
      if (!name.endsWith('.js') || skip(name)) continue
      const text = readFileSync(new URL(name, dir), 'utf8')
      for (const match of text.matchAll(/\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) {
        const key = match[2].replace(/\\'/g, "'")
        for (const loc of locales) {
          if (!Object.hasOwn(DICTIONARY[loc] ?? {}, key)) missing.push(`${loc}:${label}/${name}: ${key}`)
        }
      }
    }
  }
  assert.deepEqual(missing, [])
})

test('dynamic learning diff state labels exist in all supported locales', async () => {
  await loadAllLocales()
  const required = ['Added', 'Modified', 'Updated', 'Removed', 'Retire skill']
  const locales = ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']
  for (const key of required) {
    for (const loc of locales) {
      assert.ok(Object.hasOwn(DICTIONARY[loc] ?? {}, key), `missing ${loc}: ${key}`)
    }
  }
})

test('every DICTIONARY.zh key exists in all other supported locales', () => {
  const missing = []
  const locales = ['zh-TW', 'ja', 'ko', 'es', 'fr', 'de']
  for (const key of Object.keys(DICTIONARY.zh)) {
    for (const loc of locales) {
      if (!Object.hasOwn(DICTIONARY[loc] ?? {}, key)) missing.push(`${loc}: ${key}`)
    }
  }
  assert.deepEqual(missing, [])
})

test('the group task board heading has its own key, apart from the drawer Tasks tab', async () => {
  await loadAllLocales()
  const client = new URL('../src/client/', import.meta.url)
  assert.match(readFileSync(new URL('task-board.js', client), 'utf8'), /bt-section-title' \}, t\('Task board'\)/)
  assert.match(readFileSync(new URL('details-drawer.js', client), 'utf8'), /tasks: 'Tasks'/)
  assert.equal(DICTIONARY.zh['Task board'], '任务板')
  assert.equal(DICTIONARY.zh.Tasks, '任务')
  assert.equal(DICTIONARY['zh-TW']['Task board'], '任務板')
  for (const loc of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
    assert.notEqual(DICTIONARY[loc]['Task board'], DICTIONARY[loc].Tasks, loc)
  }
})

test('copy follows the DSH language across all locales and stays English without a locale service', () => {
  const delegationWait = 'Wait for the delegated work to finish before starting a new part'
  assert.equal(t('Message {name}', { name: 'Chief' }), 'Message Chief')
  assert.equal(language(), 'en')
  assert.equal(dateLocale(), 'en-US')
  const mock = fakeLocale('zh')
  const off = installLocale(mock)
  try {
    assert.equal(LANGUAGES.length, 6)
    assert.equal(mock.getLocale().locales.length, 8)
    assert.equal(language(), 'zh')
    assert.equal(dateLocale(), 'zh-CN')
    assert.equal(t('Message {name}', { name: 'Chief' }), '给 Chief 发消息')
    assert.equal(t('Model'), '模型')
    assert.equal(hostText('A Bot named Writer already exists'), '已经有叫 Writer 的 Bot 了')
    assert.equal(hostText('The team needs at least one Main Bot'), '团队至少要有一个主 Bot')
    assert.equal(hostText(delegationWait), '请等已委派的任务完成后再换到新的一段')
    assert.equal(hostText('Something new'), 'Something new')
    // Whole memory messages, not only their first words, become Chinese.
    assert.equal(hostText('An entry holds at most 300 characters; this one has 301. Keep one fact per entry, or save the details as several entries in a topic.'), '一条记忆最多 300 个字符，这条有 301 个')
    assert.equal(hostText("Writer's memory's MEMORY.md would have 4100 of its 4000 characters. Make room first: move details into a topic."), '主记忆会超过 4000 个字符的上限，请先删掉一些')
    assert.equal(hostText('There is no entry 9.'), '没有第 9 条')

    mock.setActive('zh-TW')
    assert.equal(dateLocale(), 'zh-TW')
    assert.equal(t('Settings'), '設定')
    assert.equal(hostText('There is no entry 9.'), '沒有第 9 條')
    assert.equal(hostText(delegationWait), '請等已委派的任務完成後再換到新的一段')

    for (const [loc, expectedDate] of [['ja', 'ja-JP'], ['ko', 'ko-KR'], ['es', 'es-ES'], ['fr', 'fr-FR'], ['de', 'de-DE']]) {
      mock.setActive(loc)
      assert.equal(dateLocale(), expectedDate)
      assert.notEqual(t('Settings'), 'Settings')
      assert.notEqual(hostText('A Bot named Writer already exists'), 'A Bot named Writer already exists')
      assert.notEqual(hostText('The team needs at least one Main Bot'), 'The team needs at least one Main Bot')
      assert.notEqual(hostText(delegationWait), delegationWait)
    }

    // Async DSH plugins registering their own namespaces after installLocale must not collide,
    // and immediately receive missing locale supplements (e.g. ko and zh-TW).
    assert.equal(mock.dicts.has('open-in-app'), false)
    mock.register('open-in-app', {
      zh: { 'open.title': '在 {app} 中打开' },
      en: { 'open.title': 'Open in {app}' },
      ja: { 'open.title': '{app} で開く' },
    })
    assert.equal(mock.dicts.get('open-in-app')?.get('zh-tw')?.['open.title'], '在 {app} 中打開')
    assert.equal(mock.dicts.get('open-in-app')?.get('ko')?.['open.title'], '{app}에서 열기')
  } finally {
    off()
  }
  assert.equal(t('Model'), 'Model')
  assert.equal(hostText('A Bot named Writer already exists'), 'A Bot named Writer already exists')
})

test('HOST_ERRORS and DSH_LOCALE_PACKS stay aligned across all locales', () => {
  const hostTables = {
    zh: HOST_ERRORS,
    ja: HOST_ERRORS_JA,
    ko: HOST_ERRORS_KO,
    es: HOST_ERRORS_ES,
    fr: HOST_ERRORS_FR,
    de: HOST_ERRORS_DE,
  }
  const base = HOST_ERRORS_JA
  assert.ok(Array.isArray(base) && base.length > 0)
  const keyOf = re => `${re.source}/${re.flags}`
  const zhKeys = new Set(HOST_ERRORS.map(([re]) => keyOf(re)))
  assert.equal(zhKeys.size, HOST_ERRORS.length, 'HOST_ERRORS (zh) must not contain duplicate regexes')
  const groupCount = re => new RegExp(`${re.source}|`).exec('').length - 1
  for (const [loc, table] of Object.entries(hostTables)) {
    assert.equal(table.length, HOST_ERRORS.length, `HOST_ERRORS length mismatch for ${loc}`)
    const tableKeys = new Set(table.map(([re]) => keyOf(re)))
    const missing = [...zhKeys].filter(key => !tableKeys.has(key))
    const extra = [...tableKeys].filter(key => !zhKeys.has(key))
    assert.deepEqual(missing, [], `HOST_ERRORS missing zh patterns for ${loc}`)
    assert.deepEqual(extra, [], `HOST_ERRORS extra patterns vs zh for ${loc}`)
    for (let i = 0; i < table.length; i++) {
      if (loc !== 'zh') {
        assert.equal(table[i][0].source, base[i][0].source, `HOST_ERRORS[${i}] regex source mismatch for ${loc}`)
        assert.equal(table[i][0].flags, base[i][0].flags, `HOST_ERRORS[${i}] regex flags mismatch for ${loc}`)
      }
      const groups = groupCount(table[i][0])
      for (const m of table[i][1].matchAll(/\$(\d+)/g)) {
        assert.ok(Number(m[1]) >= 1 && Number(m[1]) <= groups, `HOST_ERRORS[${i}] bad $${m[1]} ref for ${loc}`)
      }
    }
  }

  const dshPacks = { ko: DSH_KO, es: DSH_ES, fr: DSH_FR, de: DSH_DE }
  const jaNamespaces = Object.keys(DSH_JA)
  for (const [loc, pack] of Object.entries(dshPacks)) {
    assert.deepEqual(Object.keys(pack), jaNamespaces, `DSH namespaces mismatch for ${loc}`)
    for (const ns of jaNamespaces) {
      assert.deepEqual(
        Object.keys(pack[ns]),
        Object.keys(DSH_JA[ns]),
        `DSH namespace ${ns} keys mismatch for ${loc}`,
      )
    }
  }
})

test('an unverifiable shipped bundle asks for a restart or app update in every locale', async () => {
  // Every locale must be resident on its own: the assertions below walk all of them,
  // and a single-locale run must not depend on an earlier test's loading side effect.
  await loadAllLocales()
  const shipped = 'Plugin files cannot be verified (ENOENT: no such file or directory). It cannot run until its directory is safe to read. Restart DS Bot and try again; if the problem persists, update or reinstall the desktop app.'
  const profile = 'Plugin files cannot be verified (ENOENT: no such file or directory). It cannot run until its directory is safe to read. Remove and reinstall the plugin if the problem persists.'
  const mock = fakeLocale('zh')
  const off = installLocale(mock)
  try {
    const zh = hostText(shipped)
    assert.equal(zh, '插件文件无法验证（ENOENT: no such file or directory）。目录可安全读取前它不能运行；请重启 DS Bot 再试，问题依旧的话更新或重装桌面端。')
    // The profile-installed copy keeps its own, still-executable sentence.
    assert.equal(hostText(profile), '插件文件无法验证（ENOENT: no such file or directory）。目录可安全读取前它不能运行；问题依旧的话，移除后重新安装。')

    mock.setActive('zh-TW')
    const tw = hostText(shipped)
    assert.notEqual(tw, zh)
    assert.match(tw, /重啟 DS Bot/)
    assert.doesNotMatch(tw, /Remove and reinstall the plugin/)

    for (const loc of ['ja', 'ko', 'es', 'fr', 'de']) {
      mock.setActive(loc)
      const text = hostText(shipped)
      assert.doesNotMatch(text, /Restart DS Bot and try again/, `${loc} fell back to English`)
      assert.doesNotMatch(text, /Remove and reinstall the plugin/, `${loc} used the profile copy`)
      assert.match(text, /DS Bot/, `${loc} dropped the product name`)
    }
  } finally {
    off()
  }
})

test('user-facing host errors translate across all non-English locales', () => {
  const samples = [
    // shared/appearance.js: a theme file whose theme is broken
    'A theme needs a name',
    'A theme needs a name and its light and dark colors',
    'Theme light.bg must be a #rrggbb color',
    // channel.js & roster.js
    'An agent preset must be named by its id',
    'The agent preset "research" cannot be used for a Bot: DS Bot needs the Bot\'s own prompt, which this preset replaces. Pick another preset in the Bot\'s settings.',
    'The default agent preset "research" cannot be used for a Bot: DS Bot needs the Bot\'s own prompt, which this preset replaces. Choose a preset for the Bot in its settings.',
    'The agent preset "research" of Writer cannot run a Bot in this DeepSeek Harness, so it keeps the preset its running conversations were made with. Pick another preset in the Bot\'s settings.',
    'This message is no longer kept',
    'No file named',
    'This file cannot be read here',
    'That wait is no longer open',
    'Nothing to send',
    'This question is no longer open',
    'This view is no longer open',
    'This is not a photo DS Bot can send',
    'A photo did not arrive. Send it again.',
    'Nothing to delete',
    'Bot browsers are off on this host',
    'This Bot has no open browser',
    'A browser poll needs a clientId',
    'This browser is not held',
    'This handoff is no longer open',
    'Avatar images must be PNG, JPEG, WebP, GIF, or SVG',
    'Pick a model before choosing a thinking level',
    'Unknown section',
    'Unknown section color',
    'Write the to-do first.',
    'That to-do is no longer on the list.',
    'Keep a to-do under 240 characters.',
    'The shared to-do list is full (40). Remove one or clear the completed items.',
    // goals.js & tasks.js
    'Write what this group should achieve, in at most 2000 characters.',
    'This group has no admin. Set one in the group settings first.',
    'This group already has a goal. Stop it first.',
    'The goal has changed. Look again.',
    'Nothing to do',
    'Write a note first.',
    'That task is already finished.',
    'No such group.',
    'No such task.',
    'No open task to cancel.',
    'The goal of "Team" is active; clear needs it to be drafting, complete or stopped.',
    // connectors & mail
    'Sign-in timed out',
    'The sign-in answer did not match this attempt (state mismatch). Try again.',
    'This connector does not sign in',
    'This connector has no server address',
    'Connector addresses must start with https://',
    'This service does not publish OAuth sign-in metadata',
    'Paste a key first',
    'No sign-in is waiting',
    'Paste the address or the code',
    'This address is not from this sign-in attempt (state mismatch). Copy the whole address again.',
    'The address has no code',
    'Enter the client ID',
    'Name the connector',
    'Enter an address or a command',
    'Only added connectors can be removed',
    'The mail connection closed during verification',
    'Google sign-in is not available in this build',
    'Enter an email address',
    'Enter the IMAP and SMTP hosts',
    'No such account',
    'This card was already answered',
    'No Google sign-in is waiting',
    'The sign-in answer is not for this attempt',
    'Google did not say which account this is',
    'The password for user@example.com is not saved',
    // im
    'This platform is not available yet',
    'Choose a Bot first',
    'This platform signs in by scanning a code; not available yet',
    'No such IM bot',
    'No such platform',
    'No such chat',
    'Choose a Bot or a group',
    'This platform has no QR login',
    'Paste the bot token first',
    'Telegram did not say who this token belongs to',
    'A webhook or another program uses this bot',
    'This token does not belong to a Discord bot',
    'Discord gave no usable gateway URL',
    'These credentials do not belong to a Slack bot',
    'WeChat answered an unreadable response',
    'WeChat rate limited the request',
    'WeChat refused the token',
    'WeChat answered 500',
    'WeChat refused the reply (invalid)',
    'Discord could not open a socket: ECONNRESET',
    'Feishu could not open a socket: ETIMEDOUT',
    'WeCom socket failed: ECONNREFUSED',
    'Bot token is required',
    'App ID must be text',
    // capabilities, secrets, learning, computer, avatar-library, models
    'Use a capability name with lowercase letters, digits, and single hyphens; connector names are reserved.',
    'Arguments must be a list of text values.',
    'Choose an MCP server, skill, or pack.',
    'A capability cannot change its kind. Delete it and save a new one.',
    'Enter a command for the MCP server.',
    'Enter a valid HTTP or HTTPS URL.',
    'Only Bots on the team can change capabilities.',
    'Only a Main Bot can change another Bot’s capabilities.',
    'This DSH cannot load MCP servers.',
    'Unknown capability operation.',
    'No capability named my-tool.',
    'The secrets file is not encrypted.',
    'Secrets are already encrypted.',
    'Secrets are not encrypted.',
    'Learning is turned off on this host',
    'AGENTS.md changed since this was proposed',
    'The Bot that learned this skill is gone',
    'my-skill changed since this was proposed',
    'A skill named my-skill exists now',
    'System permissions are not available here',
    'This host keeps no Bot data folder, so it has no avatar library.',
    'DS Bot is shutting down',
    // Extra folders & DeepSeek services / voice / credential store
    'A Bot or a group can have at most 5 extra folders',
    'Writer runs on a local agent, which keeps its own file permissions, so it has no extra folders',
    'Writer works in extra folders, and a private Bot works in its own folder only. Remove its extra folders first',
    'The DeepSeek API key (DEEPSEEK_API_KEY) is not set',
    'This DSH has no speech-to-text service (voice input is not mounted)',
    'The speech provider is registering',
    'This DSH has no credential store.',
    "DS Bot cannot tell the DeepSeek key from another server's: custom base URL is set",
  ]
  const mock = fakeLocale('zh')
  const off = installLocale(mock)
  try {
    for (const loc of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
      mock.setActive(loc)
      const missing = samples.filter(msg => hostText(msg) === msg)
      assert.deepEqual(missing, [], `${loc} left host errors untranslated`)
    }
  } finally {
    off()
  }
})

// DSH's own locale runtime, loaded as its browser module would be; rendering
// dependencies are stubs because only the dictionary registry is exercised.
const localeRuntime = (async () => {
  let registration
  const previous = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: entry => { registration = entry } } }
  try { await import('@deepseek-ai/dsh-client-locale/client') } catch { return null } finally { globalThis.window = previous }
  const stub = () => new Proxy(function () {}, { get: (_, key) => (key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '' : stub()), apply: () => stub(), construct: () => stub() })
  const runtime = registration?.factory(() => stub()).LocaleRuntime
  return typeof runtime === 'function' ? runtime : null
})()

async function realLocale() {
  const LocaleRuntime = await localeRuntime
  if (!LocaleRuntime) return null
  return new LocaleRuntime({ emit() {}, effect: fn => fn() })
}

test('a generated zh-TW dictionary leaves with the namespace owner', async (t) => {
  const locale = await realLocale()
  if (!locale) return t.skip('this DSH has no locale runtime to load')
  const off = installLocale(locale)
  try {
    locale.setLocale('zh-TW')
    const text = locale.bind('locale-owner')
    const removeOwner = locale.register('locale-owner', { en: { label: 'Old settings' }, zh: { label: '旧设置' } })
    assert.equal(text('label'), '舊設定')
    removeOwner()
    assert.equal(text('label'), 'label')

    const removeNative = locale.register('locale-owner', {
      en: { label: 'New settings' },
      zh: { label: '新设置' },
      'zh-TW': { label: '原生設定' },
    })
    assert.equal(text('label'), '原生設定')
    removeNative()
    assert.equal(text('label'), 'label')

    const removeBase = locale.register('locale-owner', { en: { label: 'Settings' }, zh: { label: '设置' } })
    assert.equal(text('label'), '設定')
    removeBase()
    assert.equal(text('label'), 'label')
  } finally {
    off()
  }
})

test('a generated language pack leaves with the namespace owner', async (t) => {
  const locale = await realLocale()
  if (!locale) return t.skip('this DSH has no locale runtime to load')
  const [ns, dict] = Object.entries(DSH_KO)[0]
  const [key, translated] = Object.entries(dict)[0]
  const off = installLocale(locale)
  try {
    locale.setLocale('ko')
    const text = locale.bind(ns)
    const before = text(key)
    const removeOwner = locale.register(ns, { en: { [key]: 'English' }, zh: { [key]: '中文' } })
    assert.equal(text(key), translated)
    removeOwner()
    assert.equal(text(key), before)
    const removeNative = locale.register(ns, { en: { [key]: 'English' }, zh: { [key]: '中文' }, ko: { [key]: '원본' } })
    assert.equal(text(key), '원본')
    removeNative()
  } finally {
    off()
  }
})

test('unloading DS Bot removes only its own dictionaries', async (t) => {
  const locale = await realLocale()
  if (!locale) return t.skip('this DSH has no locale runtime to load')
  const removeOwner = locale.register('locale-owner', { en: { label: 'Settings' }, zh: { label: '设置' } })
  const off = installLocale(locale)
  locale.setLocale('zh-TW')
  const text = locale.bind('locale-owner')
  assert.equal(text('label'), '設定')
  off()
  assert.equal(locale.bind('ds-bot')('Settings'), 'Settings')
  locale.setLocale('zh')
  assert.equal(text('label'), '设置')
  assert.doesNotThrow(() => locale.register('locale-owner', 'zh-TW', { label: '原生設定' }))
  removeOwner()
})

test('built plugin client.js registers all 7 non-English locales synchronously without async regression', async () => {
  const { runInNewContext } = await import('node:vm')
  const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let entry = null
  const stub = () => new Proxy(function () {}, {
    get: (_, key) => (key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '' : stub()),
    apply: () => stub(),
    construct: () => stub(),
  })
  const sandbox = {
    window: { __ModuleLoader__: { load: mod => { entry = mod } } },
    document: { title: '', documentElement: { lang: 'en', dataset: {}, style: { setProperty() {}, removeProperty() {} } }, head: { appendChild() {}, append() {}, querySelector: () => null }, body: { dataset: {}, style: { setProperty() {}, removeProperty() {} } }, createElement: () => ({ dataset: {}, style: {}, remove() {} }), addEventListener() {}, removeEventListener() {} },
    navigator: { language: 'en', platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    Blob,
    Event,
    CustomEvent: class {},
    MutationObserver: class { observe() {} disconnect() {} },
    Promise,
  }
  sandbox.globalThis = sandbox
  runInNewContext(code, sandbox)
  assert.ok(entry && typeof entry.factory === 'function', 'client.js should register module factory')
  const plugin = entry.factory(() => stub())
  assert.equal(typeof plugin.apply, 'function')

  // Verify the built plugin registers all 7 non-English dictionaries synchronously on installLocale.
  const mock = fakeLocale('en')
  const registered = new Map()
  const origRegister = mock.register
  mock.register = (ns, loc, dict) => {
    if (ns === 'ds-bot' && typeof loc === 'string') registered.set(loc, dict)
    return origRegister(ns, loc, dict)
  }
  const cleanups = []
  const ctx = {
    locale: mock,
    get: name => (name === 'locale' ? mock : undefined),
    effect: fn => { const off = fn(); if (typeof off === 'function') cleanups.push(off) },
    inject: (_deps, fn) => {
      if (Array.isArray(_deps) && _deps.includes('locale')) {
        const sub = { locale: mock, effect: f => { const off = f(); if (typeof off === 'function') cleanups.push(off) } }
        fn(sub)
      }
      return { dispose() {} }
    },
    on: () => () => {},
    slots: { register: () => () => {}, getVersion: () => 0, entries: () => [], subscribe: () => () => {} },
    sessions: { getSnapshot: () => ({ byId: {}, ids: [] }), subscribe: () => () => {} },
    uiWorkspace: stub(),
    uiConversation: stub(),
    uiSession: stub(),
    theme: stub(),
    layout: stub(),
  }
  try {
    plugin.apply(ctx)
  } catch {
    // Only locale initialization at the top of apply() is exercised here.
  }
  try {
    for (const loc of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
      assert.ok(registered.has(loc), `plugin client.js must synchronously register ${loc}`)
      mock.setActive(loc)
      const translated = mock.bind('ds-bot')('Settings')
      assert.notEqual(translated, 'Settings', `plugin client.js must synchronously translate Settings in ${loc}`)
    }
    mock.setActive('en')
    assert.equal(mock.bind('ds-bot')('Settings'), 'Settings')
  } finally {
    for (const off of cleanups.reverse()) { try { off() } catch { /* ignore */ } }
  }
})

test('message jump notices are translated in every supported locale', async () => {
  const keys = [
    'Could not load earlier messages',
    'Message is further back; scroll up to load more',
    'Message not found in history',
  ]
  const mock = fakeLocale('en')
  const off = installLocale(mock)
  try {
    for (const locale of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
      mock.setActive(locale)
      await ensureLocale(locale)
      for (const key of keys) assert.notEqual(t(key), key, `${locale}: ${key}`)
    }
  } finally {
    off()
  }
})

test('localAgentHostText matches only local-agent rules in zh/zh-TW and leaves unmatched text raw', async () => {
  await loadAllLocales()
  const mock = fakeLocale('zh')
  const off = installLocale(mock)
  try {
    assert.equal(
      localAgentHostText('Antigravity exited (1): configuration is required'),
      'Antigravity 意外退出（1）：configuration is required',
    )
    assert.equal(localAgentHostText('configuration is required'), 'configuration is required')
    assert.equal(localAgentHostText('model must be text'), 'model must be text')
    assert.equal(localAgentHostText('Timeout'), 'Timeout')
    assert.equal(localAgentHostText('HTTP 502'), 'HTTP 502')
    assert.equal(
      localAgentHostText('the saved local agent session could not be resumed'),
      '无法恢复已保存的本地 Agent 会话',
    )
    // Generic hostText still translates form-validation errors as before.
    assert.equal(hostText('name is required'), '请填写 name')

    mock.setActive('zh-TW')
    assert.equal(
      localAgentHostText('Antigravity exited (1): configuration is required'),
      'Antigravity 意外退出（1）：configuration is required',
    )
    assert.equal(
      localAgentHostText('the saved local agent session could not be resumed'),
      '無法恢復已儲存的本地 Agent 會話',
    )
    assert.equal(localAgentHostText('configuration is required'), 'configuration is required')

    mock.setActive('en')
    assert.equal(
      localAgentHostText('Antigravity exited (1): configuration is required'),
      'Antigravity exited (1): configuration is required',
    )
  } finally {
    off()
  }
})

test('localAgentHostText never prints a doubled period before the Traditional Chinese guidance', async () => {
  await loadAllLocales()
  const mock = fakeLocale('zh-TW')
  const off = installLocale(mock)
  try {
    const text = localAgentHostText('Antigravity did not switch to the model gemini-4-neon: Model not supported.')
    assert.match(text, /^Antigravity 無法切換模型 gemini-4-neon：Model not supported。請/)
    assert.doesNotMatch(text, /[.。]{2}/)
    mock.setActive('zh')
    const simplified = localAgentHostText('Antigravity did not switch to the model gemini-4-neon: Model not supported.')
    assert.equal(simplified, 'Antigravity 无法切换模型 gemini-4-neon：Model not supported。请在 Bot 设置中更换模型')
    const innerPunct = localAgentHostText('Codex did not switch to the model m: 失败. 请重试')
    assert.equal(innerPunct, 'Codex 无法切换模型 m：失败. 请重试。请在 Bot 设置中更换模型')
    const verbatim = localAgentHostText('Codex did not switch to the model m: see ../foo, range a..b, wait...')
    assert.equal(verbatim, 'Codex 无法切换模型 m：see ../foo, range a..b, wait。请在 Bot 设置中更换模型')
    const verbatimMiddle = localAgentHostText('Codex did not switch to the model m: wait... see ../foo (a..b).')
    assert.equal(verbatimMiddle, 'Codex 无法切换模型 m：wait... see ../foo (a..b)。请在 Bot 设置中更换模型')
  } finally {
    off()
  }
})

test('shared 8-locale registry routes Traditional Chinese separately from Simplified Chinese', async () => {
  const {
    LOCALE_CATALOG,
    SUPPORTED_LOCALES,
    DESKTOP_LANGUAGE_OPTIONS,
    MOBILE_LANGUAGE_OPTIONS,
    resolveLocale,
    normalizeMobileLangPref,
  } = await import('../src/shared/locales.js')
  assert.deepEqual(SUPPORTED_LOCALES, ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de'])
  assert.equal(LOCALE_CATALOG.length, 8)
  assert.equal(DESKTOP_LANGUAGE_OPTIONS.length, 9)
  assert.equal(MOBILE_LANGUAGE_OPTIONS.length, 9)
  for (const tag of ['zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant', 'zh-Hant-TW', 'zh_TW.UTF-8', 'zh_HK.UTF-8', 'zh_MO.Big5@euro', 'zh_Hant_TW.UTF-8', 'zh_TW@euro']) {
    assert.equal(resolveLocale(tag), 'zh-TW', `expected ${tag} -> zh-TW`)
  }
  for (const tag of ['zh', 'zh-CN', 'zh-SG', 'zh-Hans', 'zh-Hans-CN', 'zh_CN.UTF-8', 'zh.UTF-8', 'zh@pinyin']) {
    assert.equal(resolveLocale(tag), 'zh', `expected ${tag} -> zh`)
  }
  assert.equal(resolveLocale('ja-JP'), 'ja')
  assert.equal(resolveLocale('ja.UTF-8'), 'ja')
  assert.equal(resolveLocale('ja_JP.UTF-8'), 'ja')
  assert.equal(resolveLocale('ko-KR'), 'ko')
  assert.equal(resolveLocale('es-MX'), 'es')
  assert.equal(resolveLocale('fr-CA'), 'fr')
  assert.equal(resolveLocale('de-AT'), 'de')
  assert.equal(resolveLocale('de_DE@euro'), 'de')
  assert.equal(resolveLocale('pt-BR'), 'en')
  assert.equal(resolveLocale('.UTF-8'), 'en')
  for (const id of SUPPORTED_LOCALES) {
    assert.equal(normalizeMobileLangPref(id), id)
  }
  assert.equal(normalizeMobileLangPref('system'), 'system')
  assert.equal(normalizeMobileLangPref('unknown'), 'system')
})

test('all 7 non-English locales have 100% HOST_ERRORS and LOCAL_AGENT_HOST_ERRORS rule parity', async () => {
  const zh = await import('../src/client/locales/zh.js')
  const packs = [
    ['zh-TW', await import('../src/shared/locales/zh-tw.js'), 'HOST_ERRORS_TW', 'LOCAL_AGENT_HOST_ERRORS_TW'],
    ['ja', await import('../src/client/locales/ja.js'), 'HOST_ERRORS_JA', 'LOCAL_AGENT_HOST_ERRORS_JA'],
    ['ko', await import('../src/client/locales/ko.js'), 'HOST_ERRORS_KO', 'LOCAL_AGENT_HOST_ERRORS_KO'],
    ['es', await import('../src/client/locales/es.js'), 'HOST_ERRORS_ES', 'LOCAL_AGENT_HOST_ERRORS_ES'],
    ['fr', await import('../src/client/locales/fr.js'), 'HOST_ERRORS_FR', 'LOCAL_AGENT_HOST_ERRORS_FR'],
    ['de', await import('../src/client/locales/de.js'), 'HOST_ERRORS_DE', 'LOCAL_AGENT_HOST_ERRORS_DE'],
  ]
  assert.ok(zh.HOST_ERRORS.length >= 110, `expected at least 110 HOST_ERRORS, got ${zh.HOST_ERRORS.length}`)
  assert.ok(zh.LOCAL_AGENT_HOST_ERRORS.length >= 35, `expected at least 35 LOCAL_AGENT_HOST_ERRORS, got ${zh.LOCAL_AGENT_HOST_ERRORS.length}`)
  const keyOf = ([re]) => `${re.source}/${re.flags}`
  const zhHostSet = new Set(zh.HOST_ERRORS.map(keyOf))
  const zhLocalSet = new Set(zh.LOCAL_AGENT_HOST_ERRORS.map(keyOf))
  for (const [locale, mod, hostKey, localKey] of packs) {
    const hostRules = mod[hostKey]
    const localRules = mod[localKey]
    assert.equal(hostRules.length, zh.HOST_ERRORS.length, `${locale} HOST_ERRORS count mismatch`)
    assert.equal(localRules.length, zh.LOCAL_AGENT_HOST_ERRORS.length, `${locale} LOCAL_AGENT_HOST_ERRORS count mismatch`)
    const hostSet = new Set(hostRules.map(keyOf))
    const localSet = new Set(localRules.map(keyOf))
    assert.deepEqual(hostSet, zhHostSet, `${locale} HOST_ERRORS regex set mismatch`)
    assert.deepEqual(localSet, zhLocalSet, `${locale} LOCAL_AGENT_HOST_ERRORS regex set mismatch`)
    for (let i = 0; i < hostRules.length; i++) {
      assert.equal(typeof hostRules[i][1], 'string')
      assert.ok(hostRules[i][1].length > 0, `${locale} HOST_ERRORS[${i}] empty template`)
    }
    for (let i = 0; i < localRules.length; i++) {
      assert.equal(typeof localRules[i][1], 'string')
      assert.ok(localRules[i][1].length > 0, `${locale} LOCAL_AGENT_HOST_ERRORS[${i}] empty template`)
    }
  }
})

test('hostText and localAgentHostText localize across all 7 non-English locales', async () => {
  await loadAllLocales()
  const mock = fakeLocale('ja')
  const off = installLocale(mock)
  try {
    const sampleHost = 'name is required'
    const sampleGroupFolder = '/tmp/work is in or around the folder of Alice, a private Bot, so a group cannot work there'
    const sampleBotFolder = '/tmp/work is in or around the folder of Alice, a private Bot, so Bob cannot work there'
    const sampleLocal = 'the saved local agent session could not be resumed'
    const sampleSeam = 'Antigravity did not switch to the model gemini-4: Model not supported.'
    for (const locale of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
      mock.setActive(locale)
      const h = hostText(sampleHost)
      assert.notEqual(h, sampleHost, `${locale} hostText did not translate`)
      const groupMsg = hostText(sampleGroupFolder)
      assert.notEqual(groupMsg, sampleGroupFolder, `${locale} group folder error did not translate`)
      assert.ok(!groupMsg.includes('a group'), `${locale} group folder error leaked English "a group": ${groupMsg}`)
      const botMsg = hostText(sampleBotFolder)
      assert.notEqual(botMsg, sampleBotFolder, `${locale} bot folder error did not translate`)
      assert.ok(botMsg.includes('Bob'), `${locale} bot folder error lost bot name: ${botMsg}`)
      const l = localAgentHostText(sampleLocal)
      assert.notEqual(l, sampleLocal, `${locale} localAgentHostText did not translate`)
      const s = localAgentHostText(sampleSeam)
      assert.notEqual(s, sampleSeam, `${locale} localAgentHostText seam did not translate`)
      assert.doesNotMatch(s, /\.\.|。。/, `${locale} localAgentHostText produced doubled period: ${s}`)
    }
  } finally {
    off()
  }
})

test('plugin slot availability host errors and Use Bot Browser translate across all locales', async () => {
  await loadAllLocales()
  const errors = [
    'Plugin "dsh-ego-browser" is not installed in this profile.',
    'Plugin "dsh-ego-browser" is disabled in Engine plugins.',
    'Plugin "dsh:dsh-ego-browser" is not loaded yet.',
  ]
  const mock = fakeLocale('zh')
  const off = installLocale(mock)
  try {
    assert.equal(t('Use Bot Browser'), '使用 Bot Browser')
    assert.equal(hostText(errors[0]), '插件「dsh-ego-browser」未安装在当前配置中。')
    assert.equal(hostText(errors[1]), '插件「dsh-ego-browser」已在引擎插件中停用。')
    assert.equal(hostText(errors[2]), '插件「dsh:dsh-ego-browser」尚未加载。')

    mock.setActive('zh-TW')
    assert.equal(t('Use Bot Browser'), '使用 Bot Browser')
    assert.match(hostText(errors[0]), /外掛「dsh-ego-browser」未安裝/)

    for (const loc of ['ja', 'ko', 'es', 'fr', 'de']) {
      mock.setActive(loc)
      assert.notEqual(t('Use Bot Browser'), 'Use Bot Browser', `${loc} missing Use Bot Browser`)
      for (const err of errors) {
        const translated = hostText(err)
        assert.notEqual(translated, err, `${loc} did not translate: ${err}`)
        assert.match(translated, /dsh-ego-browser/, `${loc} dropped plugin name for: ${err}`)
      }
    }
  } finally {
    off()
  }
})

test('build-time OpenCC zh-TW pack has zero Simplified-character leaks, Taiwan MOE chars, and mobile parity', async () => {
  const { ZH_TW, HOST_ERRORS_TW, LOCAL_AGENT_HOST_ERRORS_TW, toTraditional } = await import('../src/shared/locales/zh-tw.js')
  const clientZhTw = await import('../src/client/locales/zh-tw.js')
  assert.deepEqual(
    Object.keys(clientZhTw).sort(),
    ['convertDict', 'convertHostErrors', 'toTraditional'],
    'client/locales/zh-tw.js must only re-export lightweight runtime helpers without pulling in ZH_TW/zh.js',
  )
  const {
    convertZhToTw,
    findSimplifiedLeaks,
    generateMobileZhTwModule,
    generateZhTwModule,
    generateZhTwRuntimeModule,
    MOBILE_ZH_TW_OUTPUT,
    ZH_TW_OUTPUT,
    ZH_TW_RUNTIME_OUTPUT,
  } = await import('../scripts/build-zh-tw.mjs')
  assert.equal(ZH_TW['Revoke'], '撤銷')
  assert.equal(ZH_TW['Undo'], '復原')
  assert.equal(ZH_TW['Preview after'], '預覽門檻')

  // Guard against semantic reversals and polysemous mis-substitutions in zh-TW.
  assert.equal(
    ZH_TW['Local credentials were cleared, but remote revocation was not confirmed.'],
    '本地憑據已清除，但未能確認遠端憑據已撤銷。',
  )
  assert.equal(
    ZH_TW['Your ChatGPT session expired or was revoked. Sign in again.'],
    '你的 ChatGPT 會話已過期或被撤銷，請重新登入。',
  )
  assert.equal(toTraditional('会话已过期或被撤销'), '會話已過期或被撤銷')
  assert.equal(
    ZH_TW['Unsent messages and attachments could not be saved and will be removed.'],
    '未傳送的訊息和附件未能儲存，重新載入後將會丟失。',
  )
  assert.equal(ZH_TW['Talks to'], '對話對象')
  assert.equal(ZH_TW['Talks to {bot}'], '對話對象 {bot}')
  assert.equal(ZH_TW['Custom API'], '自訂接口')
  assert.equal(ZH_TW['Endpoint'], '接口地址')
  assert.equal(ZH_TW['No items'], '沒有項目')
  assert.equal(ZH_TW['Items'], '項目')
  assert.equal(ZH_TW['Connection lost. Reconnect now'], '連線異常，點選立即重連')
  assert.equal(ZH_TW['Stage {n} passed · now stage {m}: {next}'], '階段 {n} 已通過 · 進入階段 {m}：{next}')
  assert.equal(ZH_TW['All {count} stages passed'], '{count} 個階段全部通過')
  assert.equal(ZH_TW['Evidence: {text}'], '通過的依據：{text}')
  assert.equal(ZH_TW['On. Agents with a token can reach DS Bot at {url}'], '已開啟。持有令牌的 Agent 可透過 {url} 存取 DS Bot')
  assert.equal(toTraditional('新增代码模式，Bot 可通过写代码一次完成多步任务'), '新增程式碼模式，Bot 可透過寫程式碼一次完成多步任務')
  assert.equal(ZH_TW['Create an app in the developer console and add a robot.'], '在開發者後台建立應用，新增機器人。')
  assert.equal(ZH_TW['The model service blocked the content'], '模型服務的內容審核攔截了這條內容')
  assert.equal(ZH_TW['Binary'], '二進位')
  assert.equal(ZH_TW['Binary file'], '二進位檔案')
  assert.equal(ZH_TW['At most {max} models can be kept'], '最多只能保留 {max} 個模型')
  assert.ok(
    HOST_ERRORS_TW.some(([, tmpl]) => tmpl === '最多只能保留 $1 個模型'),
    'HOST_ERRORS_TW must keep 只能 (not 隻能) for model limit error',
  )
  assert.equal(ZH_TW['Extensions'], '擴充功能')
  assert.match(
    ZH_TW['Choose the agent’s tools and how it works. Use Standard mode for everyday tasks, or Creator mode to add capabilities to DSH.'],
    /擴充 DSH 的能力/,
  )
  assert.equal(ZH_TW['Global plugins'], '全域外掛')
  assert.equal(ZH_TW['Disabled globally; agent presets provide it per session'], '全域已停用，由 Agent 預設按會話提供')
  assert.equal(ZH_TW['Exposes port on all interfaces; use a wss:// proxy'], '會在全部網路卡暴露埠，請配合 wss:// 代理使用')
  assert.equal(toTraditional('优化桌面端文字选中'), '優化桌面端文字選中')
  assert.equal(toTraditional('打开团队列表'), '打開團隊列表')
  assert.equal(toTraditional('Android 安装包补齐 v1 / v2 / v3 签名，首次安装识别更顺畅'), 'Android 安裝包補齊 v1 / v2 / v3 簽名，首次安裝識別更順暢')
  assert.equal(toTraditional('添加标签与标签页'), '新增標籤與分頁')
  assert.equal(toTraditional('牙签'), '牙籤')
  assert.equal(toTraditional('抽签'), '抽籤')
  assert.equal(toTraditional('允许抽签助手求签并查看签筒，签收并签署协议'), '允許抽籤助手求籤並檢視籤筒，簽收並簽署協議')
  assert.equal(toTraditional('请求签名并要求签收，请求签一下'), '請求簽名並要求簽收，請求簽一下')
  assert.equal(toTraditional('需要求签，央求签个名，求签名'), '需要求籤，央求簽個名，求簽名')
  assert.equal(toTraditional('互相干活却毫无干劲，与我无干，若干活动继续'), '互相幹活卻毫無幹勁，與我無干，若干活動繼續')
  assert.equal(toTraditional('不相干部门，无干部，假若干活，若干干部'), '不相干部門，無幹部，假若幹活，若干幹部')
  assert.equal(toTraditional('为群内空闲 Bot 开启干净新段，干脆利落继续干活'), '為群內空閒 Bot 開啟乾淨新段，乾脆利落繼續幹活')
  assert.equal(
    toTraditional('优化记忆去重与资料整理，减少团队记录中的无效干扰信息'),
    '優化記憶去重與資料整理，減少團隊記錄中的無效干擾資訊',
  )
  assert.equal(toTraditional('避免干预或干涉不相干的若干任务'), '避免干預或干涉不相干的若干任務')
  assert.equal(toTraditional('中文粗体更准确，搜索更精准，等待批准'), '中文粗體更準確，搜尋更精準，等待批准')
  // Runtime `toTraditional()` and build-time `convertZhToTw()` must handle Taiwan terminology
  // in a single longest-match pass without post-pass cross-word rewrites or corrupting Traditional text.
  for (const [sample, expected] of [
    ['全局性设置', '全域設定'],
    ['粘贴板', '剪貼簿'],
    ['扩充套件', '擴充功能'],
    ['许可权与二进位制', '權限與二進位'],
    ['许可权限', '許可權限'],
    ['許可權限', '許可權限'],
    ['默认预设集', '預設的預設集'],
    ['默认 Agent 预设集', '預設的 Agent 預設集'],
    ['全局性能', '全域效能'],
    ['全局性质', '全域性質'],
    ['把纸粘贴板子上', '把紙貼上板子上'],
    ['粘贴板块', '貼上板塊'],
    ['默认预设集合', '預設的預設集合'],
    ['默认 Agent 预设集合', '預設的 Agent 預設集合'],
    ['默认预设集成', '預設的預設集整合'],
    ['這是一隻能飛的鳥', '這是一隻能飛的鳥'],
    ['在牆上貼上板子', '在牆上貼上板子'],
    ['稽核', '稽核'],
    ['系統稽核日誌', '系統稽核日誌'],
    ['全域性能監控', '全域效能監控'],
    ['全域性質', '全域性質'],
    ['預設集集合', '預設集集合'],
    ['檢視帳號與權限，透過設定檔管理伺服器', '檢視帳號與權限，透過設定檔管理伺服器'],
    ['“测试”与‘引用’', '「測試」與『引用』'],
    ['繁荣', '繁榮'],
    ['乐购买练爱汉卖', '樂購買練愛漢賣'],
    ['合并分支并入主线', '合併分支併入主線'],
    ['头发与发型', '頭髮與髮型'],
    ['字段名称', '欄位名稱'],
    ['占用', '佔用'],
    ['占用内存', '佔用記憶體'],
    ['占有', '佔有'],
    ['占比', '佔比'],
    ['这个浏览器的 cookie 数据库正被占用。', '這個瀏覽器的 cookie 資料庫正被佔用。'],
    ['旅游', '旅遊'],
    ['游戏', '遊戲'],
    ['漫游', '漫遊'],
    ['准时', '準時'],
    ['准则', '準則'],
    ['水准', '水準'],
    ['批准', '批准'],
    ['上游与下游', '上游與下游'],
    ['复杂', '複雜'],
    ['复杂任务在后台并行执行', '複雜任務在後台並行執行'],
    ['复合', '複合'],
    ['复数', '複數'],
    ['复用', '複用'],
    ['复选框', '複選框'],
    ['复核与复查', '複核與複查'],
    ['批复', '批覆'],
    ['显示二维码', '顯示 QR Code'],
    ['二维码已过期', 'QR Code 已過期'],
    ['扫描二维码以配对', '掃描 QR Code 以配對'],
    ['前台与后台', '前台與後台'],
    ['添加一台电脑', '新增一台電腦'],
  ]) {
    assert.equal(toTraditional(sample), expected, `toTraditional(${sample})`)
    assert.equal(toTraditional(sample), convertZhToTw(sample), `runtime/build parity for ${sample}`)
  }
  assert.equal(
    ZH_TW['Click "Turn on & pair" or "Show QR code" and scan from the mobile app.'],
    '點選「開啟並配對」或「顯示 QR Code」，在手機端掃碼配對。',
  )
  assert.equal(ZH_TW['Foreground'], '可以動前台')
  assert.equal(ZH_TW['In the foreground'], '前台')
  assert.equal(ZH_TW['{name} · foreground'], '{name} · 前台')
  for (const [key, val] of Object.entries(ZH_TW)) {
    assert.ok(!val.includes('臺'), `ZH_TW[${JSON.stringify(key)}] must use unified 台 instead of 臺: ${val}`)
    assert.doesNotMatch(val, /[\u4e00-\u9fff]QR Code|QR Code[\u4e00-\u9fff]/, `ZH_TW[${JSON.stringify(key)}] missing space around QR Code: ${val}`)
  }

  // Runtime `toTraditional()` must convert zh release notes without Simplified leaks.
  const releaseNotes = JSON.parse(readFileSync(new URL('../src/shared/release-notes.json', import.meta.url), 'utf8'))
  assert.ok(Array.isArray(releaseNotes) && releaseNotes.length > 0, 'release-notes.json must be a non-empty top-level array')
  const releaseNoteLeaks = []
  let checkedReleaseEntries = 0
  for (const entry of releaseNotes) {
    const zhNote = entry?.notes?.zh
    if (!zhNote) continue
    checkedReleaseEntries += 1
    const converted = toTraditional(JSON.stringify(zhNote))
    const found = findSimplifiedLeaks(converted)
    if (found.length) releaseNoteLeaks.push(`${entry.version}: ${[...new Set(found)].join('')}`)
  }
  assert.ok(checkedReleaseEntries > 0, 'expected at least one zh release note entry to be checked')
  assert.deepEqual(releaseNoteLeaks, [], `Simplified leaks in runtime-converted release notes:\n${releaseNoteLeaks.join('\n')}`)

  // Compact delta module and runtime converter must stay small and decoupled.
  const zhTwRuntimeSrc = readFileSync(ZH_TW_RUNTIME_OUTPUT, 'utf8')
  const zhTwRuntimeLf = zhTwRuntimeSrc.replace(/\r\n/g, '\n')
  assert.doesNotMatch(zhTwRuntimeSrc, /from\s+['"]\.\/zh\.js['"]/, 'zh-tw-runtime.js must not import ./zh.js')
  const zhTwSrc = readFileSync(ZH_TW_OUTPUT, 'utf8')
  const zhTwLf = zhTwSrc.replace(/\r\n/g, '\n')
  const zhTwCombinedBytes = Buffer.byteLength(zhTwRuntimeLf, 'utf8') + Buffer.byteLength(zhTwLf, 'utf8')
  assert.ok(
    zhTwCombinedBytes < 60_000,
    `src/shared/locales/zh-tw*.js should stay compact (<60 KB combined), got ${zhTwCombinedBytes} bytes`,
  )

  // RUNTIME_HANT must use Taiwan MOE standard forms (為/裡/啟/鐘/帳), not HK/classical variants (爲/佔/裏/啓/賬).
  // Note: surname `锺` (U+953A) legitimately maps to `鍾`, while `钟` (U+949F) must map to `鐘`.
  const runtimeHantMatch = zhTwRuntimeSrc.match(/const RUNTIME_HANT = ("(?:\\.|[^"\\])*")/)
  assert.ok(runtimeHantMatch, 'expected RUNTIME_HANT declaration in zh-tw-runtime.js')
  const runtimeHant = JSON.parse(runtimeHantMatch[1])
  for (const forbidden of ['爲', '佔', '裏', '啓', '賬']) {
    assert.ok(!runtimeHant.includes(forbidden), `RUNTIME_HANT must not contain non-TW variant ${forbidden}`)
  }
  assert.equal(toTraditional('为占里启钟账优'), '為占裡啟鐘帳優', 'runtime single-char Taiwan MOE standard forms')
  for (const required of ['為', '裡', '啟', '鐘', '帳', '優']) {
    assert.ok(runtimeHant.includes(required), `RUNTIME_HANT must contain Taiwan standard ${required}`)
  }
  for (const sample of ['干擾', '干預', '干係', '干涉', '接口', '合併', '佔用', '干擾与干扰']) {
    assert.equal(
      toTraditional(sample),
      convertZhToTw(sample),
      `runtime toTraditional must match build-time convertZhToTw on already-Traditional/mixed input ${JSON.stringify(sample)}`,
    )
  }
  assert.equal(toTraditional('干擾'), '干擾')
  assert.equal(toTraditional('干預'), '干預')
  assert.equal(toTraditional('干係'), '干係')

  const leaks = []
  for (const [k, v] of Object.entries(ZH_TW)) {
    const found = findSimplifiedLeaks(v)
    if (found.length) leaks.push(`ZH_TW[${JSON.stringify(k)}]: ${found.join('')}`)
  }
  for (let i = 0; i < HOST_ERRORS_TW.length; i++) {
    const found = findSimplifiedLeaks(HOST_ERRORS_TW[i][1])
    if (found.length) leaks.push(`HOST_ERRORS_TW[${i}]: ${found.join('')}`)
  }
  for (let i = 0; i < LOCAL_AGENT_HOST_ERRORS_TW.length; i++) {
    const found = findSimplifiedLeaks(LOCAL_AGENT_HOST_ERRORS_TW[i][1])
    if (found.length) leaks.push(`LOCAL_AGENT_HOST_ERRORS_TW[${i}]: ${found.join('')}`)
  }

  // Generated zh-tw modules must stay in exact sync with build-zh-tw.mjs (quotes + phrases + s2twp).
  assert.equal(zhTwRuntimeLf, generateZhTwRuntimeModule(), 'src/shared/locales/zh-tw-runtime.js drifted from build-zh-tw.mjs')
  assert.equal(zhTwLf, generateZhTwModule(), 'src/shared/locales/zh-tw.js drifted from build-zh-tw.mjs')
  for (const blockName of ['DELTA_HOST_ERRORS', 'DELTA_LOCAL_AGENT_HOST_ERRORS']) {
    const match = zhTwSrc.match(new RegExp(`const ${blockName} = (\\{[\\s\\S]*?\\n\\})`))
    assert.ok(match, `expected ${blockName} declaration in zh-tw.js`)
    const deltaObj = JSON.parse(match[1])
    for (const key of Object.keys(deltaObj)) {
      assert.ok(key.startsWith('/'), `${blockName} must be keyed by regex pattern string, not positional index "${key}"`)
    }
  }
  const mobileZhTwSrc = readFileSync(MOBILE_ZH_TW_OUTPUT, 'utf8')
  assert.equal(mobileZhTwSrc.replace(/\r\n/g, '\n'), generateMobileZhTwModule(), 'mobile/src/ui/locales/zh-tw.ts drifted from build-zh-tw.mjs')
  assert.doesNotMatch(mobileZhTwSrc, /[“”‘’]/, 'mobile/src/ui/locales/zh-tw.ts must use Taiwan corner brackets 「」')
  assert.doesNotMatch(mobileZhTwSrc, /二維碼|標籤頁|許可權|這臺|映象|團佇列表/, 'mobile/src/ui/locales/zh-tw.ts contains Mainland/corrupted terms')
  assert.deepEqual(leaks, [], `Simplified character leaks in zh-tw:\n${leaks.join('\n')}`)
})

test('hostText trims leading and trailing whitespace before matching HOST_ERRORS and dict keys', async () => {
  const locale = fakeLocale('ja')
  const off = installLocale(locale)
  try {
    await ensureLocale('ja')
    assert.equal(
      hostText('  No model is available yet. Add one in Settings.\n'),
      hostText('No model is available yet. Add one in Settings.'),
    )
    assert.notEqual(
      hostText('  No model is available yet. Add one in Settings.\n'),
      '  No model is available yet. Add one in Settings.\n',
    )
    assert.equal(hostText('  Settings  '), hostText('Settings'))
  } finally {
    off()
  }
})

test('locale.resolveText skips runtime toTraditional when text already provides explicit Traditional Chinese key and preserves English apostrophes', async () => {
  const { toTraditional } = await import('../src/shared/locales/zh-tw.js')
  const { convertZhToTw } = await import('../scripts/build-zh-tw.mjs')
  // English intra-word and plural possessive curly apostrophes and pure-English smart quotes
  // must stay intact while Chinese single/double quotes still convert.
  for (const [sample, expected] of [
    ['Bot’s settings', 'Bot’s settings'],
    ['Bots’ folders and “quotes”', 'Bots’ folders and “quotes”'],
    ['don’t rewrite it’s or 1990’s', 'don’t rewrite it’s or 1990’s'],
    ['查看 Bots’ 文件夹', '檢視 Bots’ 資料夾'],
    ['查看 Bots’.', '檢視 Bots’.'],
    ['中文“双引号”与‘单引号’以及 Bot’s 设置', '中文「雙引號」與『單引號』以及 Bot’s 設定'],
    ['‘Bot’ 的设置', '『Bot』 的設定'],
    ['‘Bot’s’ 的设置', '『Bot’s』 的設定'],
  ]) {
    assert.equal(toTraditional(sample), expected, `toTraditional(${sample})`)
    assert.equal(convertZhToTw(sample), expected, `convertZhToTw(${sample})`)
  }

  const locale = fakeLocale('zh-TW')
  locale.resolveText = (text) => {
    if (typeof text !== 'object' || text === null) return String(text ?? '')
    for (const key of ['zh-TW', 'zh-tw', 'zh_TW', 'zh-Hant', 'zh-HK', 'zh-MO', 'zh', 'en']) {
      if (typeof text[key] === 'string' && text[key].trim() !== '') return text[key]
    }
    return ''
  }
  const off = installLocale(locale)
  try {
    await ensureLocale('zh-TW')
    // Explicit Traditional Chinese keys (zh-TW/zh_TW/zh-tw/zh-Hant/zh-HK/zh-MO) must not be rewritten by toTraditional().
    assert.equal(locale.resolveText({ 'zh-TW': '原生设置文案', zh: '简体设置' }), '原生设置文案')
    assert.equal(locale.resolveText({ zh_TW: '原生设置文案', zh: '简体设置' }), '原生设置文案')
    assert.equal(locale.resolveText({ 'zh-tw': '原生设置文案', zh: '简体设置' }), '原生设置文案')
    assert.equal(locale.resolveText({ 'zh-Hant': '原生设置文案', zh: '简体设置' }), '原生设置文案')
    assert.equal(locale.resolveText({ 'zh-HK': '原生设置文案', zh: '简体设置' }), '原生设置文案')
    assert.equal(locale.resolveText({ 'zh-MO': '原生设置文案', zh: '简体设置' }), '原生设置文案')
    // Empty, whitespace-only, or non-string zh-TW entries that fall back to zh must still be converted to Traditional.
    assert.equal(locale.resolveText({ 'zh-TW': '', zh: '旧设置' }), '舊設定')
    assert.equal(locale.resolveText({ 'zh-TW': '   ', zh: '旧设置' }), '舊設定')
    assert.equal(locale.resolveText({ 'zh-TW': undefined, zh: '旧设置' }), '舊設定')
    assert.equal(locale.resolveText({ 'zh-TW': null, zh: '旧设置' }), '舊設定')
    assert.equal(locale.resolveText({ 'zh-TW': 123, zh: '旧设置' }), '舊設定')
    // Without any Traditional Chinese key, zh fallback is converted via toTraditional().
    assert.equal(locale.resolveText({ zh: '旧设置', en: 'Old settings' }), '舊設定')
    // English fallback with curly apostrophes or smart quotes is preserved verbatim.
    assert.equal(locale.resolveText({ en: 'Bot’s settings' }), 'Bot’s settings')
    assert.equal(locale.resolveText({ en: 'Bots’ folders and “quotes”' }), 'Bots’ folders and “quotes”')
  } finally {
    off()
  }
})

test('every SettingsTour step copy string translates across all 7 non-English locales', async () => {
  await loadAllLocales()
  const { parse } = await import('acorn')
  const src = readFileSync(new URL('../src/client/settings-tour.js', import.meta.url), 'utf8')
  const ast = parse(src, { ecmaVersion: 2024, sourceType: 'module' })
  const keys = new Set()
  const add = value => { if (typeof value === 'string' && value.trim() !== '') keys.add(value) }
  for (const m of src.matchAll(/\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) add(m[2].replace(/\\'/g, "'").replace(/\\"/g, '"'))
  const stepFields = new Set(['title', 'cue', 'points', 'examples'])
  const collectStrings = (node) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'Literal' && typeof node.value === 'string') add(node.value)
    else if (node.type === 'ArrayExpression') node.elements.forEach(collectStrings)
    else if (node.type === 'ConditionalExpression') { collectStrings(node.consequent); collectStrings(node.alternate) }
  }
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'Property' && node.key?.type === 'Identifier' && stepFields.has(node.key.name)) collectStrings(node.value)
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(walk)
      else if (v && typeof v.type === 'string') walk(v)
    }
  }
  walk(ast)
  assert.ok(keys.size > 200, `expected >200 SettingsTour i18n keys (got ${keys.size})`)
  for (const loc of ['zh', 'zh-TW', 'ja', 'ko', 'de', 'es', 'fr']) {
    const dict = DICTIONARY[loc] ?? {}
    const missing = [...keys].filter(key => !Object.hasOwn(dict, key))
    assert.deepEqual(missing, [], `${loc} missing SettingsTour translations`)
    for (const key of keys) {
      const value = dict[key]
      assert.equal(typeof value, 'string', `${loc} non-string value for ${key}`)
      assert.ok(value.trim().length > 0, `${loc} empty value for ${key}`)
      for (const placeholder of key.match(/\{[a-zA-Z0-9_]+\}/g) ?? []) {
        assert.ok(value.includes(placeholder), `${loc} dropped placeholder ${placeholder} in ${key}`)
      }
      if (loc === 'zh-TW') {
        const simplifiedResidual = value.match(/[严习净厂抢拥挥携监积绍职脱觉赋遥驱筛]/g)
        assert.equal(simplifiedResidual, null, `zh-TW tour string still contains simplified char(s) ${JSON.stringify(simplifiedResidual)} in "${value}"`)
      }
    }
  }
})

test('ds-bot/package.json files excludes raw non-runtime locale catalogs while keeping zh-tw and its zh dependency', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const files = pkg.files ?? []
  const sharedIdx = files.indexOf('src/shared/')
  const excludeIdx = files.indexOf('!src/shared/locales/*.js')
  const zhIdx = files.indexOf('src/shared/locales/zh.js')
  const zhTwRuntimeIdx = files.indexOf('src/shared/locales/zh-tw-runtime.js')
  const zhTwIdx = files.indexOf('src/shared/locales/zh-tw.js')
  assert.ok(sharedIdx >= 0, 'expected src/shared/ in package.json files')
  assert.ok(excludeIdx > sharedIdx, 'expected !src/shared/locales/*.js after src/shared/ in package.json files')
  assert.ok(zhIdx > excludeIdx, 'expected src/shared/locales/zh.js re-included after exclusion (imported by zh-tw.js)')
  assert.ok(zhTwRuntimeIdx > excludeIdx, 'expected src/shared/locales/zh-tw-runtime.js re-included after exclusion for alpha-release')
  assert.ok(zhTwIdx > excludeIdx, 'expected src/shared/locales/zh-tw.js re-included after exclusion for alpha-release')
  for (const loc of ['ja', 'ko', 'es', 'fr', 'de']) {
    assert.equal(files.includes(`src/shared/locales/${loc}.js`), false, `expected src/shared/locales/${loc}.js to remain excluded from npm pack`)
  }
})
