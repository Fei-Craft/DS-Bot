import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ANNOUNCEMENTS_STATE_KEY,
  createMobileAnnouncementStore,
  fetchAnnouncementsFromSources,
  mobileAnnouncementsDisabledByEnv,
  resolveMobileAnnouncementUrls,
} from './announcements-core.ts'

const MOBILE_FEED = {
  schemaVersion: 1,
  announcements: [
    {
      id: '2026-12-25-mobile-info',
      publishedAt: '2026-12-25',
      startsAt: '2026-12-25T00:00:00Z',
      expiresAt: '2026-12-31T23:59:59Z',
      severity: 'info',
      platforms: ['mobile'],
      minVersion: '0.4.0',
      locales: {
        zh: { title: '移动端通知', body: '这是一条官方公告。' },
        en: { title: 'Mobile notice', body: 'This is an official notice.' },
      },
    },
    {
      id: '2026-12-25-desktop-only',
      publishedAt: '2026-12-25',
      severity: 'critical',
      platforms: ['desktop'],
      locales: {
        en: { title: 'Desktop only', body: 'Should not show on phone.' },
      },
    },
  ],
}

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    storage: {
      async getItemAsync(key: string) { return map.get(key) ?? null },
      async setItemAsync(key: string, value: string) { map.set(key, value) },
    },
  }
}

test('fetchAnnouncementsFromSources falls back across mirrors, respects empty primary, and handles 304', async () => {
  const seen: Array<{ url: string; etag: string | null }> = []
  let scenario: 'fallback' | 'not-modified' | 'empty-primary' = 'fallback'
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined
    seen.push({ url, etag: headers?.['If-None-Match'] ?? null })
    if (scenario === 'fallback') {
      if (url.includes('primary.example')) return new Response('down', { status: 502 })
      return new Response(JSON.stringify(MOBILE_FEED), {
        status: 200,
        headers: { etag: '"m1"' },
      })
    }
    if (scenario === 'not-modified') {
      if (url.includes('primary.example')) return new Response('down', { status: 502 })
      return new Response(null, { status: 304, headers: { etag: '"m1"' } })
    }
    if (url.includes('primary.example')) {
      return new Response(JSON.stringify({ schemaVersion: 1, announcements: [] }), { status: 200 })
    }
    throw new Error('mirror should not run after valid empty primary')
  }) as unknown as typeof fetch

  const urls = ['https://primary.example/announcements.json', 'https://mirror.example/announcements.json']
  const first = await fetchAnnouncementsFromSources(urls, { fetchImpl: fakeFetch })
  assert.equal(first.status, 'ok')
  if (first.status === 'ok') {
    assert.equal(first.sourceUrl, urls[1])
    assert.equal(first.etag, '"m1"')
    assert.equal(first.items.length, 2)
  }

  scenario = 'not-modified'
  const second = await fetchAnnouncementsFromSources(urls, {
    fetchImpl: fakeFetch,
    cachedSourceUrl: urls[1],
    etag: '"m1"',
  })
  assert.equal(second.status, 'not-modified')
  assert.equal(seen.at(-1)?.etag, '"m1"')

  scenario = 'empty-primary'
  const third = await fetchAnnouncementsFromSources(urls, { fetchImpl: fakeFetch })
  assert.equal(third.status, 'ok')
  if (third.status === 'ok') {
    assert.deepEqual(third.items, [])
  }
})

test('mobile announcement store filters by platform, auto-opens once, persists dismiss, and honors toggles and env', async () => {
  const { map, storage } = makeMemoryStorage()
  let enabledPref = true
  let fetchCount = 0
  let clock = Date.parse('2026-12-25T12:00:00Z')

  const fakeFetch = (async () => {
    fetchCount += 1
    return new Response(JSON.stringify(MOBILE_FEED), {
      status: 200,
      headers: { etag: '"e1"' },
    })
  }) as unknown as typeof fetch

  const store = createMobileAnnouncementStore({
    storage,
    readEnabled: async () => enabledPref,
    writeEnabled: async (next) => { enabledPref = next },
    getVersion: () => '0.4.15',
    getPlatform: () => ['mobile', 'ios'],
    env: { EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: 'https://primary.example/announcements.json' },
    fetchImpl: fakeFetch,
    now: () => clock,
  })

  const snap = await store.refresh({ force: true, autoOpen: true })
  assert.equal(fetchCount, 1)
  assert.deepEqual(snap.pending.map(a => a.id), ['2026-12-25-mobile-info'])
  assert.equal(snap.modal.open, true)
  assert.equal(snap.modal.mode, 'auto')

  // Dismissing persists and removes from pending while keeping in active list for manual view.
  await store.dismiss('2026-12-25-mobile-info')
  store.closeModal('auto')
  const afterDismiss = store.getSnapshot()
  assert.equal(afterDismiss.pending.length, 0)
  assert.equal(afterDismiss.active.length, 1)
  assert.equal(afterDismiss.modal.open, false)
  assert.ok(map.get(ANNOUNCEMENTS_STATE_KEY)?.includes('2026-12-25-mobile-info'))

  // Manual open shows active notices even after dismissal.
  store.openManual()
  assert.equal(store.getSnapshot().modal.open, true)
  assert.equal(store.getSnapshot().modal.mode, 'manual')
  assert.equal(store.getSnapshot().modal.items.length, 1)
  store.closeModal('manual')

  // Disabling preference stops future fetches.
  await store.setEnabled(false)
  assert.equal(enabledPref, false)
  clock += 60 * 60_000
  await store.refresh({ force: true })
  assert.equal(fetchCount, 1)

  // Env helpers.
  assert.equal(mobileAnnouncementsDisabledByEnv({ EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED: '1' }), 'EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED')
  assert.equal(mobileAnnouncementsDisabledByEnv({ DS_BOT_ANNOUNCEMENTS_DISABLED: 'true' }), 'DS_BOT_ANNOUNCEMENTS_DISABLED')
  assert.deepEqual(resolveMobileAnnouncementUrls({ EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: 'https://custom.example/a.json' }), ['https://custom.example/a.json'])
})

test('mobile store deduplicates concurrent load(), respects timer vs resume cooldown, and recovers after toggle OFF->ON', async () => {
  const { storage } = makeMemoryStorage()
  let readCalls = 0
  let releaseRead!: () => void
  const readGate = new Promise<void>(resolve => { releaseRead = resolve })
  const slowStorage = {
    async getItemAsync(key: string) {
      readCalls += 1
      await readGate
      return storage.getItemAsync(key)
    },
    setItemAsync: storage.setItemAsync,
  }
  let enabledPref = true
  let fetchCalls = 0
  let clock = Date.parse('2026-12-25T12:00:00Z')
  let firstFetchStarted!: () => void
  const firstFetchGate = new Promise<void>(resolve => { firstFetchStarted = resolve })

  const store = createMobileAnnouncementStore({
    storage: slowStorage,
    readEnabled: async () => enabledPref,
    writeEnabled: async (next) => { enabledPref = next },
    getVersion: () => '0.4.15',
    getPlatform: () => ['mobile', 'ios'],
    env: { EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: 'https://primary.example/announcements.json' },
    fetchImpl: ((_url: string, init?: RequestInit) => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        firstFetchStarted()
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return Promise.resolve(new Response(JSON.stringify(MOBILE_FEED), { status: 200 }))
    }) as unknown as typeof fetch,
    now: () => clock,
  })

  // Concurrent load() calls hydrate storage once and never clobber subsequent mutations.
  const p1 = store.load()
  const p2 = store.load()
  releaseRead()
  await Promise.all([p1, p2])
  assert.equal(readCalls, 1)

  // Abort in-flight fetch via setEnabled(false), then setEnabled(true) starts a new fetch.
  const abortedRefresh = store.refresh({ force: true, autoOpen: false })
  await firstFetchGate
  await store.setEnabled(false)
  await abortedRefresh
  await store.setEnabled(true)
  for (let i = 0; i < 40 && store.getSnapshot().pending.length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(fetchCalls, 2)
  assert.equal(store.getSnapshot().pending.length, 1)

  // Foreground resume within cooldown skips fetch; timer poll with respectPollCooldown=false runs.
  clock += 10 * 60_000
  await store.refresh({ force: false, autoOpen: false, respectPollCooldown: true })
  assert.equal(fetchCalls, 2)
  await store.refresh({ force: false, autoOpen: false, respectPollCooldown: false })
  assert.equal(fetchCalls, 3)
})

test('mobile setEnabled cancels synchronously and serializes rapid OFF->ON toggles without aborting newer fetch', async () => {
  const { storage } = makeMemoryStorage()
  const written: boolean[] = []
  let markFirstWriteStarted!: () => void
  const firstWriteStarted = new Promise<void>(resolve => { markFirstWriteStarted = resolve })
  let releaseFirstWrite!: () => void
  const firstWriteGate = new Promise<void>(resolve => { releaseFirstWrite = resolve })
  let fetchCalls = 0
  let firstFetchAborted = false
  let markFirstFetchStarted!: () => void
  const firstFetchStarted = new Promise<void>(resolve => { markFirstFetchStarted = resolve })
  const store = createMobileAnnouncementStore({
    storage,
    readEnabled: async () => true,
    writeEnabled: async (value) => {
      if (written.length === 0) {
        markFirstWriteStarted()
        await firstWriteGate
      }
      written.push(value)
    },
    getVersion: () => '0.4.15',
    getPlatform: () => ['mobile', 'ios'],
    env: { EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: 'https://primary.example/announcements.json' },
    fetchImpl: async (_url, init) => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        markFirstFetchStarted()
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            firstFetchAborted = true
            reject(new Error('aborted'))
          }, { once: true })
        })
      }
      return new Response(JSON.stringify(MOBILE_FEED), { status: 200 })
    },
    now: () => Date.parse('2026-12-26T00:00:00Z'),
  })

  await store.load()
  const inflight = store.refresh({ force: true, autoOpen: false })
  await firstFetchStarted
  // Toggle OFF: in-flight fetch must abort BEFORE writeEnabled(false) finishes.
  const offPromise = store.setEnabled(false)
  await firstWriteStarted
  assert.equal(firstFetchAborted, true)
  // Rapidly toggle ON while writeEnabled(false) is still pending on disk.
  const onPromise = store.setEnabled(true)
  releaseFirstWrite()
  await Promise.all([inflight, offPromise, onPromise])
  for (let i = 0; i < 40 && store.getSnapshot().pending.length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(written, [false, true])
  assert.equal(store.getSnapshot().enabled, true)
  assert.equal(fetchCalls, 2)
  assert.equal(store.getSnapshot().pending.length, 1)
})

test('mobile fetch validates redirects, strips If-None-Match cross-origin, and auto modal closes on withdrawal/expiry', async () => {
  const seenHeaders: Array<{ url: string; etag: string | null }> = []
  const res = await fetchAnnouncementsFromSources(
    ['https://bad-http.example/a.json', 'https://bad-ip.example/a.json', 'https://primary.example/a.json'],
    {
      etag: '"etag-1"',
      cachedSourceUrl: 'https://primary.example/a.json',
      fetchImpl: async (input, init) => {
        const url = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        seenHeaders.push({ url, etag: headers['If-None-Match'] ?? null })
        if (url === 'https://bad-http.example/a.json') {
          return new Response('', { status: 302, headers: { location: 'http://downgrade.example/a.json' } })
        }
        if (url === 'https://bad-ip.example/a.json') {
          return new Response('', { status: 302, headers: { location: 'https://127.0.0.1/a.json' } })
        }
        if (url === 'https://primary.example/a.json') {
          return new Response('', { status: 302, headers: { location: 'https://cdn.example/a.json' } })
        }
        if (url === 'https://cdn.example/a.json') {
          return new Response(JSON.stringify(MOBILE_FEED), { status: 200 })
        }
        throw new Error(`unexpected url ${url}`)
      },
    },
  )
  assert.equal(res.status, 'ok')
  assert.deepEqual(seenHeaders, [
    { url: 'https://bad-http.example/a.json', etag: null },
    { url: 'https://bad-ip.example/a.json', etag: null },
    { url: 'https://primary.example/a.json', etag: '"etag-1"' },
    { url: 'https://cdn.example/a.json', etag: null },
  ])

  // Open auto modal closes immediately when a background refresh withdraws notices.
  const { storage } = makeMemoryStorage()
  let clock = Date.parse('2026-12-26T00:00:00Z')
  let withdrawn = false
  const store = createMobileAnnouncementStore({
    storage,
    readEnabled: async () => true,
    writeEnabled: async () => {},
    getVersion: () => '0.4.15',
    getPlatform: () => ['mobile', 'ios'],
    env: { EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: 'https://primary.example/announcements.json' },
    fetchImpl: async () => new Response(
      JSON.stringify(withdrawn ? { schemaVersion: 1, announcements: [] } : MOBILE_FEED),
      { status: 200 },
    ),
    now: () => clock,
  })
  await store.refresh({ force: true, autoOpen: true })
  assert.equal(store.getSnapshot().modal.open, true)
  assert.equal(store.getSnapshot().modal.mode, 'auto')

  withdrawn = true
  clock += 31 * 60_000
  await store.refresh({ force: false, autoOpen: true, respectPollCooldown: false })
  assert.equal(store.getSnapshot().modal.open, false)
  assert.deepEqual(store.getSnapshot().pending, [])
})
