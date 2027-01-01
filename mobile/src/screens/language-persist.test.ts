import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import type { LangLoadError, LangPref } from '../ui/i18n.ts'

interface MockState {
  lang: LangPref
  loadError: LangLoadError | null
  writeImpl: (patch: Record<string, string>) => Promise<void>
  selectLangImpl?: (lang: LangPref, options?: { onBeforeNotify?: (committed: LangPref) => void }) => Promise<boolean>
}

async function loadFreshPersist(state: MockState) {
  const token = `lang-persist-${Date.now()}-${Math.random().toString(36).slice(2)}`
  ;(globalThis as Record<string, unknown>)[`__${token}`] = state
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../store.ts') {
        return { url: `mock:store/${token}`, shortCircuit: true }
      }
      if (specifier === '../ui/i18n.ts') {
        return { url: `mock:i18n/${token}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === `mock:store/${token}`) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const s = globalThis[${JSON.stringify(`__${token}`)}]
            export function writePrefs(patch) { return s.writeImpl(patch) }
          `,
        }
      }
      if (url === `mock:i18n/${token}`) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const s = globalThis[${JSON.stringify(`__${token}`)}]
            export function getLang() { return s.lang }
            export function getLangLoadError() { return s.loadError }
            export function selectLang(lang, options) {
              return s.selectLangImpl ? s.selectLangImpl(lang, options) : Promise.resolve(true)
            }
            export function t(key) { return key }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  try {
    const mod = await import(`./language-persist.ts?${token}`) as typeof import('./language-persist.ts')
    return {
      mod,
      cleanup: () => {
        hooks.deregister()
        delete (globalThis as Record<string, unknown>)[`__${token}`]
      },
    }
  } catch (err) {
    hooks.deregister()
    delete (globalThis as Record<string, unknown>)[`__${token}`]
    throw err
  }
}

test('persistLanguagePref surfaces writePrefs rejection and clears on retry success', async ctx => {
  let failWrite = true
  const state: MockState = {
    lang: 'zh',
    loadError: null,
    writeImpl: async () => {
      if (failWrite) throw new Error('disk full')
    },
  }
  const { mod, cleanup } = await loadFreshPersist(state)
  ctx.after(cleanup)

  let notifications = 0
  const off = mod.onPersistErrorChange(() => { notifications++ })
  ctx.after(off)

  const ok1 = await mod.persistLanguagePref('zh')
  assert.equal(ok1, false)
  assert.equal(notifications, 1)
  assert.deepEqual(mod.readPersistError(), { id: 'zh', message: 'disk full' })
  assert.deepEqual(mod.readLanguageError(), { id: 'zh', message: 'disk full' })

  // Retry succeeds and clears the error.
  failWrite = false
  const ok2 = await mod.persistLanguagePref('zh')
  assert.equal(ok2, true)
  assert.equal(mod.readPersistError(), null)
  assert.equal(mod.readLanguageError(), null)
})

test('concurrent committed switch ignores stale writePrefs rejection from superseded selection', async ctx => {
  let rejectFirst!: (err: Error) => void
  let resolveSecond!: () => void
  let callCount = 0
  const state: MockState = {
    lang: 'fr',
    loadError: null,
    writeImpl: () => {
      callCount++
      if (callCount === 1) {
        return new Promise<void>((_, reject) => { rejectFirst = reject })
      }
      return new Promise<void>((resolve) => { resolveSecond = resolve })
    },
  }
  const { mod, cleanup } = await loadFreshPersist(state)
  ctx.after(cleanup)

  const first = mod.persistLanguagePref('fr')
  // User immediately switches to loaded 'en', committing 'en' and starting a newer write.
  state.lang = 'en'
  const second = mod.persistLanguagePref('en')

  rejectFirst(new Error('stale fr write failed'))
  assert.equal(await first, false)
  assert.equal(mod.readPersistError(), null, 'stale fr failure must not overwrite newer committed en selection')

  resolveSecond()
  assert.equal(await second, true)
  assert.equal(mod.readPersistError(), null)
})

test('in-flight writePrefs failure is preserved when a subsequent unloaded pick fails and rolls back', async ctx => {
  let rejectFrWrite!: (err: Error) => void
  const state: MockState = {
    lang: 'fr',
    loadError: null,
    writeImpl: () => new Promise<void>((_, reject) => { rejectFrWrite = reject }),
  }
  const { mod, cleanup } = await loadFreshPersist(state)
  ctx.after(cleanup)

  // 1) Loaded 'fr' is committed and writePrefs({ lang: 'fr' }) is in flight.
  const frWrite = mod.persistLanguagePref('fr')

  // 2) User taps unloaded 'ja' — pick() does NOT call persistLanguagePref before ja commits.
  // 3) Meanwhile 'fr' writePrefs rejects while 'ja' is loading.
  rejectFrWrite(new Error('storage io error'))
  assert.equal(await frWrite, false)

  // 4) 'ja' pack load fails and selectLang rolls back to 'fr', setting langLoadError for 'ja'.
  state.lang = 'fr'
  state.loadError = { pref: 'ja', locale: 'ja', message: 'offline' }

  // The active preference ('fr') persist error is preserved on rollback, while the newer 'ja'
  // load failure takes precedence in readLanguageError() so Retry targets 'ja'.
  assert.deepEqual(mod.readPersistError(), { id: 'fr', message: 'storage io error' })
  assert.deepEqual(mod.readLanguageError(), { id: 'ja', message: 'offline' })

  // Once the load error is cleared while 'fr' remains active, the preserved persist error surfaces.
  state.loadError = null
  assert.deepEqual(mod.readLanguageError(), { id: 'fr', message: 'storage io error' })
})

test('stale persistError for rolled-back locale does not mask a newer unloaded locale load failure', async ctx => {
  const state: MockState = {
    lang: 'ja',
    loadError: null,
    writeImpl: async () => { throw new Error('disk full') },
  }
  const { mod, cleanup } = await loadFreshPersist(state)
  ctx.after(cleanup)

  // 1) Selecting 'ja' succeeds, then persisting 'ja' fails.
  assert.equal(await mod.persistLanguagePref('ja'), false)
  assert.deepEqual(mod.readLanguageError(), { id: 'ja', message: 'disk full' })

  // 2) User taps unloaded 'fr', which fails to load and rolls back to 'ja'.
  state.lang = 'ja'
  state.loadError = { pref: 'fr', locale: 'fr', message: 'chunk load failed' }

  // 3) readLanguageError() must surface the newer 'fr' load error so Retry retries 'fr', not 'ja'.
  assert.deepEqual(mod.readLoadError(), { id: 'fr', message: 'chunk load failed' })
  assert.deepEqual(mod.readLanguageError(), { id: 'fr', message: 'chunk load failed' })
  assert.deepEqual(mod.readPersistError(), { id: 'ja', message: 'disk full' })
})

test('writePrefs rejection before subscriber mounts is still observable via readLanguageError() after subscribing', async ctx => {
  let rejectWrite!: (err: Error) => void
  const state: MockState = {
    lang: 'ja',
    loadError: null,
    writeImpl: () => new Promise<void>((_, reject) => { rejectWrite = reject }),
  }
  const { mod, cleanup } = await loadFreshPersist(state)
  ctx.after(cleanup)

  // 1) Start persisting 'ja' while the remounted screen has rendered (initial readLanguageError() === null)
  //    but has not yet executed its mount useEffect to subscribe.
  const pending = mod.persistLanguagePref('ja')
  assert.equal(mod.readLanguageError(), null)

  // 2) writePrefs rejects during the render-to-effect remount window with zero subscribers.
  rejectWrite(new Error('storage unavailable'))
  assert.equal(await pending, false)

  // 3) Mount effect subscribes and immediately reconciles via readLanguageError().
  let notified = 0
  const off = mod.onPersistErrorChange(() => { notified++ })
  ctx.after(off)
  assert.equal(notified, 0)
  assert.deepEqual(mod.readLanguageError(), { id: 'ja', message: 'storage unavailable' })
})

test('persistLanguagePref serializes writes and coalesces superseded intermediate selections', async ctx => {
  const started: string[] = []
  let activeWrites = 0
  let maxConcurrent = 0
  const resolvers: Array<() => void> = []
  const state: MockState = {
    lang: 'fr',
    loadError: null,
    writeImpl: (patch) => {
      started.push(patch.lang ?? '')
      activeWrites++
      maxConcurrent = Math.max(maxConcurrent, activeWrites)
      return new Promise<void>(resolve => {
        resolvers.push(() => {
          activeWrites--
          resolve()
        })
      })
    },
  }
  const { mod, cleanup } = await loadFreshPersist(state)
  ctx.after(cleanup)

  assert.equal(mod.isLanguagePersistInFlight(), false)
  const p1 = mod.persistLanguagePref('fr')
  assert.equal(mod.isLanguagePersistInFlight(), true)
  state.lang = 'zh'
  const p2 = mod.persistLanguagePref('zh')
  state.lang = 'en'
  const p3 = mod.persistLanguagePref('en')
  assert.equal(mod.isLanguagePersistInFlight(), true)

  // Only the first write should be dispatched while in flight; 'zh' is coalesced by 'en'.
  assert.deepEqual(started, ['fr'])
  assert.equal(maxConcurrent, 1)
  assert.equal(await p2, false)
  assert.equal(mod.isLanguagePersistInFlight(), true)

  resolvers.shift()!()
  assert.equal(await p1, false)
  assert.deepEqual(started, ['fr', 'en'])
  assert.equal(maxConcurrent, 1)
  assert.equal(mod.isLanguagePersistInFlight(), true)

  resolvers.shift()!()
  assert.equal(await p3, true)
  assert.equal(mod.isLanguagePersistInFlight(), false)
  assert.equal(mod.readPersistError(), null)
})

test('onLanguagePersistSettled fires only when the persist queue becomes idle', async ctx => {
  const resolvers: Array<{ resolve: () => void; reject: (err: Error) => void }> = []
  const state: MockState = {
    lang: 'fr',
    loadError: null,
    writeImpl: () => new Promise<void>((resolve, reject) => {
      resolvers.push({ resolve, reject })
    }),
  }
  const { mod, cleanup } = await loadFreshPersist(state)
  ctx.after(cleanup)

  let settledCount = 0
  const off = mod.onLanguagePersistSettled(() => {
    assert.equal(mod.isLanguagePersistInFlight(), false, 'must only notify once queue is idle')
    settledCount++
  })

  const p1 = mod.persistLanguagePref('fr')
  const p2 = mod.persistLanguagePref('ja')
  assert.equal(settledCount, 0)

  // First write settles, but queued 'ja' immediately starts -> must not notify yet.
  resolvers.shift()!.resolve()
  assert.equal(await p1, false)
  assert.equal(settledCount, 0)
  assert.equal(mod.isLanguagePersistInFlight(), true)

  // Second write fails and queue becomes idle -> notifies once.
  resolvers.shift()!.reject(new Error('disk full'))
  assert.equal(await p2, false)
  assert.equal(settledCount, 1)
  assert.equal(mod.isLanguagePersistInFlight(), false)

  // After unsubscribe, subsequent settled writes do not notify.
  off()
  const p3 = mod.persistLanguagePref('en')
  resolvers.shift()!.resolve()
  assert.equal(await p3, true)
  assert.equal(settledCount, 1)
})

test('store.writePrefs does not mutate prefsCache on failure and serializes concurrent writes', async ctx => {
  const token = `store-prefs-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const storage = new Map<string, string>()
  let failNextSet = true
  let activeSets = 0
  let maxConcurrentSets = 0
  const setResolvers: Array<() => void> = []
  let holdSets = false
  ;(globalThis as Record<string, unknown>)[`__${token}`] = {
    getItemAsync: async (key: string) => storage.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
      activeSets++
      maxConcurrentSets = Math.max(maxConcurrentSets, activeSets)
      try {
        if (holdSets) {
          await new Promise<void>(resolve => { setResolvers.push(resolve) })
        }
        if (failNextSet) {
          failNextSet = false
          throw new Error('secure store unavailable')
        }
        storage.set(key, value)
      } finally {
        activeSets--
      }
    },
  }
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './storage') {
        return { url: `mock:storage/${token}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === `mock:storage/${token}`) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const s = globalThis[${JSON.stringify(`__${token}`)}]
            export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 0
            export const getItemAsync = (k) => s.getItemAsync(k)
            export const setItemAsync = (k, v) => s.setItemAsync(k, v)
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  ctx.after(() => {
    hooks.deregister()
    delete (globalThis as Record<string, unknown>)[`__${token}`]
  })

  const store = await import(`../store.ts?${token}`) as typeof import('../store.ts')
  // 1) Initial failed writePrefs({ lang: 'zh' }) must NOT poison prefsCache.
  await assert.rejects(store.writePrefs({ lang: 'zh' }), /secure store unavailable/)
  assert.deepEqual(await store.readPrefs(), {})
  assert.deepEqual(store.peekPrefs(), {})

  // 2) Subsequent unrelated writePrefs({ theme: 'dark' }) persists only theme, not failed lang='zh'.
  await store.writePrefs({ theme: 'dark' })
  assert.deepEqual(await store.readPrefs(), { theme: 'dark' })
  assert.deepEqual(JSON.parse(storage.get('dsbot.prefs') ?? '{}'), { theme: 'dark' })

  // 3) Concurrent writePrefs calls serialize without overlapping setItemAsync and keep both keys.
  holdSets = true
  const w1 = store.writePrefs({ lang: 'ja' })
  const w2 = store.writePrefs({ enterToSend: 'on' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(setResolvers.length, 1, 'second writePrefs must wait for first setItemAsync to settle')
  setResolvers.shift()!()
  await w1
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(setResolvers.length, 1)
  setResolvers.shift()!()
  await w2
  assert.equal(maxConcurrentSets, 1)
  assert.deepEqual(await store.readPrefs(), { theme: 'dark', lang: 'ja', enterToSend: 'on' })
})

test('selectAndPersistLang marks persist in-flight before onLangChange fires (prevents pendingPrefsSync microtask race)', async ctx => {
  const token = `select-persist-race-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const events: string[] = []
  let failJaWrite = true
  let resolveZhWrite!: () => void
  let rejectJaWrite!: (err: Error) => void
  let prefsCache: Record<string, string> = { lang: 'en' }
  const prefListeners = new Set<() => void>()
  ;(globalThis as Record<string, unknown>)[`__${token}`] = {
    writePrefs: (patch: Record<string, string>) => new Promise<void>((resolve, reject) => {
      if (patch.lang === 'zh') {
        resolveZhWrite = () => {
          prefsCache = { ...prefsCache, ...patch }
          prefListeners.forEach(fn => fn())
          resolve()
        }
        return
      }
      if (patch.lang === 'ja') {
        rejectJaWrite = (err: Error) => {
          if (failJaWrite) {
            reject(err)
          } else {
            prefsCache = { ...prefsCache, ...patch }
            prefListeners.forEach(fn => fn())
            resolve()
          }
        }
        return
      }
      prefsCache = { ...prefsCache, ...patch }
      prefListeners.forEach(fn => fn())
      resolve()
    }),
    readPrefs: async () => ({ ...prefsCache }),
    onPrefsChange: (fn: () => void) => {
      prefListeners.add(fn)
      return () => { prefListeners.delete(fn) }
    },
  }
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../store.ts') {
        return { url: `mock:store/${token}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === `mock:store/${token}`) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const s = globalThis[${JSON.stringify(`__${token}`)}]
            export const writePrefs = (p) => s.writePrefs(p)
            export const readPrefs = () => s.readPrefs()
            export const onPrefsChange = (fn) => s.onPrefsChange(fn)
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  ctx.after(() => {
    hooks.deregister()
    delete (globalThis as Record<string, unknown>)[`__${token}`]
  })

  const i18n = await import(`../ui/i18n.ts?${token}`) as typeof import('../ui/i18n.ts')
  // Import language-persist with the same i18n module by overriding ../ui/i18n.ts to point to the same query.
  const i18nHooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../ui/i18n.ts' && context.parentURL?.includes(token)) {
        return { url: new URL(`../ui/i18n.ts?${token}`, import.meta.url).href, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
  ctx.after(() => i18nHooks.deregister())
  const persist = await import(`./language-persist.ts?${token}`) as typeof import('./language-persist.ts')

  // Simulate App.tsx useLang() reconciliation state machine.
  let lastPrefsLang: LangPref = 'en'
  let pendingPrefsSync = false
  const apply = (prefs: Record<string, string>) => {
    const next = (prefs.lang ?? 'system') as LangPref
    if (i18n.isSelectLangInFlight() || persist.isLanguagePersistInFlight()) {
      if (next !== lastPrefsLang) pendingPrefsSync = true
      return
    }
    const persistErr = persist.readPersistError()
    if (persistErr !== null && next !== i18n.getLang()) return
    if (next === lastPrefsLang) return
    lastPrefsLang = next
    events.push(`revert:${next}`)
    i18n.setLang(next)
  }
  const flush = () => {
    if (!pendingPrefsSync || i18n.isSelectLangInFlight() || persist.isLanguagePersistInFlight()) return
    pendingPrefsSync = false
    void (globalThis as Record<string, any>)[`__${token}`].readPrefs().then(apply)
  }
  const offPrefs = (globalThis as Record<string, any>)[`__${token}`].onPrefsChange(() => {
    void (globalThis as Record<string, any>)[`__${token}`].readPrefs().then(apply)
  })
  const offLang = i18n.onLangChange(() => {
    events.push(`onLang:${i18n.getLang()}:persistInFlight=${persist.isLanguagePersistInFlight()}`)
    flush()
  })
  const offSettled = persist.onLanguagePersistSettled(flush)
  ctx.after(() => { offPrefs(); offLang(); offSettled() })

  // 1) Start at 'en', tap preloaded 'zh' (commits immediately, writePrefs in flight).
  i18n.setLang('en')
  events.length = 0
  const zhSelection = persist.selectAndPersistLang('zh')
  assert.equal(await zhSelection, true)
  assert.equal(i18n.getLang(), 'zh')
  assert.equal(persist.isLanguagePersistInFlight(), true)

  // 2) Before 'zh' writePrefs resolves, tap unloaded 'ja'.
  const jaSelection = persist.selectAndPersistLang('ja')
  assert.equal(i18n.isSelectLangInFlight(), true)

  // 3) While 'ja' is loading, 'zh' writePrefs resolves -> sets pendingPrefsSync=true.
  resolveZhWrite()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(pendingPrefsSync, true)

  // 4) 'ja' finishes loading: selectAndPersistLang must start persistLanguagePref('ja')
  //    BEFORE notifyLangListeners() so onLang sees persistInFlight=true and does NOT revert to 'zh'.
  assert.equal(await jaSelection, true)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(i18n.getLang(), 'ja', 'newly loaded ja must not be reverted to zh')
  assert.equal(events.some(e => e.startsWith('revert:')), false, `unexpected revert: ${events.join(', ')}`)
  assert.ok(events.includes('onLang:ja:persistInFlight=true'), `expected persistInFlight=true during onLang: ${events.join(', ')}`)

  // 5) 'ja' writePrefs fails -> error must NOT be suppressed and 'ja' must stay active.
  rejectJaWrite(new Error('keychain locked'))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(i18n.getLang(), 'ja')
  assert.deepEqual(persist.readPersistError(), { id: 'ja', message: 'keychain locked' })
})

test('A -> B -> A switch reconciles native channels when deferred read() returns unchanged lastPrefsLang', async ctx => {
  const token = `lang-aba-${Date.now()}-${Math.random().toString(36).slice(2)}`
  let storedLang = 'en'
  const prefListeners = new Set<() => void>()
  const readResolvers: Array<() => void> = []
  let resolveZhWrite!: () => void
  let resolveEnWrite!: () => void
  let writeCount = 0

  ;(globalThis as Record<string, unknown>)[`__${token}`] = {
    writePrefs: (patch: Record<string, string>) => {
      writeCount++
      if (writeCount === 1) {
        return new Promise<void>(resolve => {
          resolveZhWrite = () => {
            storedLang = patch.lang ?? storedLang
            for (const fn of prefListeners) fn()
            resolve()
          }
        })
      }
      return new Promise<void>(resolve => {
        resolveEnWrite = () => {
          storedLang = patch.lang ?? storedLang
          for (const fn of prefListeners) fn()
          resolve()
        }
      })
    },
    readPrefs: () => {
      const snapshot = storedLang
      return new Promise<Record<string, string>>(resolve => {
        readResolvers.push(() => resolve({ lang: snapshot }))
      })
    },
    onPrefsChange: (fn: () => void) => {
      prefListeners.add(fn)
      return () => { prefListeners.delete(fn) }
    },
  }

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../store.ts' && context.parentURL?.includes(token)) {
        return { url: `mock:store/${token}`, shortCircuit: true }
      }
      if (specifier === '../ui/i18n.ts' && context.parentURL?.includes(token)) {
        return { url: new URL(`../ui/i18n.ts?${token}`, import.meta.url).href, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === `mock:store/${token}`) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const s = globalThis[${JSON.stringify(`__${token}`)}]
            export function writePrefs(patch) { return s.writePrefs(patch) }
            export function readPrefs() { return s.readPrefs() }
            export function onPrefsChange(fn) { return s.onPrefsChange(fn) }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  ctx.after(() => {
    hooks.deregister()
    delete (globalThis as Record<string, unknown>)[`__${token}`]
  })

  const i18n = await import(`../ui/i18n.ts?${token}`) as typeof import('../ui/i18n.ts')
  const persist = await import(`./language-persist.ts?${token}`) as typeof import('./language-persist.ts')

  // Mirror App.tsx useLang() state machine for the en -> zh -> en native sync race.
  const nativeSynced: string[] = []
  let lastPrefsLang: LangPref = 'en'
  let lastNativeKey: string | null = 'en:en'
  let pendingPrefsSync = false

  const syncNativeChannels = () => {
    if (
      i18n.isSelectLangInFlight() ||
      persist.isLanguagePersistInFlight() ||
      i18n.getLangLoadError() !== null ||
      persist.readPersistError() !== null
    ) {
      return
    }
    const nextKey = `${i18n.getLang()}:${i18n.resolvedLang()}`
    if (lastNativeKey === nextKey) return
    lastNativeKey = nextKey
    nativeSynced.push(nextKey)
  }
  const read = () => void (globalThis as Record<string, any>)[`__${token}`].readPrefs().then(apply)
  const flushPendingPrefsSync = () => {
    if (i18n.isSelectLangInFlight() || persist.isLanguagePersistInFlight()) return
    if (pendingPrefsSync) {
      pendingPrefsSync = false
      read()
      return
    }
    syncNativeChannels()
  }
  const apply = (prefs: Record<string, string>) => {
    const next = (prefs.lang ?? 'system') as LangPref
    if (i18n.isSelectLangInFlight() || persist.isLanguagePersistInFlight()) {
      if (next !== lastPrefsLang) pendingPrefsSync = true
      return
    }
    if (persist.readPersistError() !== null && next !== i18n.getLang()) return
    if (next === lastPrefsLang) {
      if (next === i18n.getLang()) syncNativeChannels()
      return
    }
    lastPrefsLang = next
    i18n.setLang(next)
  }

  const offPrefs = (globalThis as Record<string, any>)[`__${token}`].onPrefsChange(read)
  const offLang = i18n.onLangChange(() => { syncNativeChannels(); flushPendingPrefsSync() })
  const offSettled = persist.onLanguagePersistSettled(flushPendingPrefsSync)
  ctx.after(() => { offPrefs(); offLang(); offSettled() })

  i18n.setLang('en')
  nativeSynced.length = 0

  // 1) Switch en -> zh; zh write resolves before its async readPrefs() completes.
  assert.equal(await persist.selectAndPersistLang('zh'), true)
  resolveZhWrite()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(nativeSynced, ['zh:zh'])
  assert.equal(lastPrefsLang, 'en')
  assert.equal(readResolvers.length, 1)

  // 2) Switch back zh -> en before step 1's readPrefs() resolves.
  assert.equal(await persist.selectAndPersistLang('en'), true)
  assert.equal(persist.isLanguagePersistInFlight(), true)
  assert.equal(lastNativeKey, 'zh:zh')

  // 3) Step 1's readPrefs({ lang: 'zh' }) resolves during en's in-flight write -> sets pendingPrefsSync.
  readResolvers.shift()!()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(pendingPrefsSync, true)

  // 4) Step 2's writePrefs({ lang: 'en' }) finishes; flushPendingPrefsSync() defers to read().
  resolveEnWrite()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(pendingPrefsSync, false)

  // 5) Drain pending readPrefs({ lang: 'en' }) calls; apply() sees next === lastPrefsLang ('en')
  //    and must still reconcile Android native channels back to 'en:en'.
  while (readResolvers.length > 0) readResolvers.shift()!()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(lastNativeKey, 'en:en')
  assert.deepEqual(nativeSynced, ['zh:zh', 'en:en'])
})