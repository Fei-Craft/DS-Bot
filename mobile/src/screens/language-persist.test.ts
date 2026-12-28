import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import type { LangLoadError, LangPref } from '../ui/i18n.ts'

interface MockState {
  lang: LangPref
  loadError: LangLoadError | null
  writeImpl: (patch: Record<string, string>) => Promise<void>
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