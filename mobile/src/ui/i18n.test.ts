import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import {
  clockLabel,
  dayLabel,
  ensureLang,
  getLang,
  getLangLoadError,
  hostText,
  isForegroundLanguageActive,
  isLangLoaded,
  isSelectLangInFlight,
  listSeparator,
  localAgentHostText,
  messageClock,
  MOBILE_LANGUAGE_OPTIONS,
  normalizeMobileLangPref,
  onLangChange,
  resolvedLang,
  resolveTargetLocale,
  selectLang,
  setForegroundLanguageActive,
  setLang,
  SUPPORTED_LOCALES,
  t,
  timeLabel,
  weekdayList,
  weekdayShort,
  type LocaleId,
} from './i18n.ts'

const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort()

test('shared 8-locale registry and Traditional Chinese resolution on mobile', () => {
  assert.deepEqual(SUPPORTED_LOCALES, ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de'])
  assert.deepEqual(
    MOBILE_LANGUAGE_OPTIONS.map(o => o.id),
    ['system', 'en', 'zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de'],
  )
  assert.deepEqual(
    MOBILE_LANGUAGE_OPTIONS.slice(1).map(o => o.label),
    ['English', '简体中文', '繁體中文', '日本語', '한국어', 'Español', 'Français', 'Deutsch'],
  )

  for (const tag of ['zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant', 'zh-Hant-TW']) {
    assert.equal(resolveTargetLocale('system', tag), 'zh-TW', `expected ${tag} -> zh-TW`)
  }
  for (const tag of ['zh', 'zh-CN', 'zh-SG', 'zh-Hans']) {
    assert.equal(resolveTargetLocale('system', tag), 'zh', `expected ${tag} -> zh`)
  }
  assert.equal(resolveTargetLocale('system', 'ja-JP'), 'ja')
  assert.equal(resolveTargetLocale('system', 'ko-KR'), 'ko')
  assert.equal(resolveTargetLocale('system', 'es-ES'), 'es')
  assert.equal(resolveTargetLocale('system', 'fr-FR'), 'fr')
  assert.equal(resolveTargetLocale('system', 'de-DE'), 'de')
  assert.equal(resolveTargetLocale('system', 'it-IT'), 'en')

  for (const id of SUPPORTED_LOCALES) {
    assert.equal(normalizeMobileLangPref(id), id)
  }
  assert.equal(normalizeMobileLangPref('system'), 'system')
  assert.equal(normalizeMobileLangPref('invalid'), 'system')
})

test('non-default locale packs load lazily and keep the last loaded language visible while loading', async ctx => {
  const prev = getLang()
  ctx.after(() => setLang(prev))

  // Default locales are ready synchronously; non-default packs are not eagerly parsed.
  assert.equal(isLangLoaded('en'), true)
  assert.equal(isLangLoaded('zh'), true)
  assert.equal(isLangLoaded('ko'), false)

  setLang('zh')
  assert.equal(resolvedLang(), 'zh')
  assert.equal(t('Language'), '语言')

  // Switching to an unloaded pack keeps the last loaded language visible synchronously.
  setLang('ko')
  assert.equal(getLang(), 'ko')
  assert.equal(resolvedLang(), 'zh')
  assert.equal(t('Language'), '语言')

  // Once the async pack finishes loading, the UI switches to the newly selected locale.
  await ensureLang('ko')
  assert.equal(isLangLoaded('ko'), true)
  assert.equal(resolvedLang(), 'ko')
  assert.equal(t('Language'), '언어')
  assert.equal(t('Matches device language'), '기기 언어에 맞춤')
})

test('selectLang ignores stale async completions superseded by a newer selection across remounts', async ctx => {
  const prev = getLang()
  ctx.after(() => setLang(prev))

  assert.equal(isLangLoaded('ja'), false)
  setLang('en')
  assert.equal(getLang(), 'en')

  // Start an async selection for an unloaded pack ('ja'), then supersede it synchronously
  // with 'zh' (as when LanguageSettings unmounts and a fresh mount picks another language).
  const stalePick = selectLang('ja')
  setLang('zh')
  assert.equal(getLang(), 'zh')
  assert.equal(resolvedLang(), 'zh')

  const applied = await stalePick
  assert.equal(applied, false, 'stale selectLang must report false when superseded')
  assert.equal(getLang(), 'zh', 'stale selectLang must not overwrite newer lang preference')
  assert.equal(resolvedLang(), 'zh', 'stale selectLang must not overwrite active display locale')
})

test('no-op setLang with unchanged active locale does not cancel in-flight selectLang or notify listeners', async ctx => {
  const prev = getLang()
  ctx.after(() => {
    setForegroundLanguageActive(false)
    setLang(prev)
  })

  assert.equal(isLangLoaded('de'), false)
  setLang('en')
  assert.equal(getLang(), 'en')
  assert.equal(resolvedLang(), 'en')
  assert.equal(getLangLoadError(), null)

  let notifications = 0
  const off = onLangChange(() => { notifications += 1 })
  ctx.after(off)

  const inFlight = selectLang('de')
  assert.equal(isSelectLangInFlight(), true, 'isSelectLangInFlight must be true while selectLang awaits an unloaded pack')
  // Calling setLang with the already-active language must be a no-op so it
  // never silently cancels an in-flight selectLang.
  setLang('en')
  assert.equal(notifications, 0, 'no-op setLang must not notify listeners')

  const applied = await inFlight
  assert.equal(isSelectLangInFlight(), false, 'isSelectLangInFlight must reset once selectLang settles')
  assert.equal(applied, true, 'no-op setLang must not cancel in-flight selectLang')
  assert.equal(getLang(), 'de')
  assert.equal(resolvedLang(), 'de')

  setForegroundLanguageActive(true)
  assert.equal(isForegroundLanguageActive(), true)
  setForegroundLanguageActive(false)
  assert.equal(isForegroundLanguageActive(), false)
})

test('mobile-only packs cover all keys with matching placeholders and zero Simplified leaks in zh-TW', async () => {
  const [tw, ja, ko, es, fr, de, { ZH }, { toTraditional }] = await Promise.all([
    import('./locales/zh-tw.ts'),
    import('./locales/ja.ts'),
    import('./locales/ko.ts'),
    import('./locales/es.ts'),
    import('./locales/fr.ts'),
    import('./locales/de.ts'),
    import('../../../ds-bot/src/shared/locales/zh.js'),
    import('../../../ds-bot/src/shared/locales/zh-tw.js'),
  ])

  // Anchor key parity directly to MOBILE_ZH + MOBILE_SENSE in mobile/src/ui/i18n.ts so
  // mobile-only PRs catch missing/stale keys in zh-tw.ts and every other locale pack.
  const i18nSource = readFileSync(new URL('./i18n.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const mobileZhMatch = i18nSource.match(/const MOBILE_ZH:\s*Record<string,\s*string>\s*=\s*(\{[\s\S]*?\n\})/)
  assert.ok(mobileZhMatch, 'expected MOBILE_ZH dictionary in mobile/src/ui/i18n.ts')
  const allMobileZh = runInNewContext(`(${mobileZhMatch[1]})`, Object.create(null)) as Record<string, string>
  const senseMatch = i18nSource.match(/const MOBILE_SENSE\s*=\s*new Set\((\[[\s\S]*?\])\)/)
  const mobileSense = new Set<string>(senseMatch ? (runInNewContext(senseMatch[1], Object.create(null)) as string[]) : [])
  const referenceKeys = Object.keys(allMobileZh)
    .filter(k => !Object.hasOwn(ZH, k) || mobileSense.has(k))
    .sort()
  assert.ok(referenceKeys.length >= 332, `expected at least 332 mobile-only keys, got ${referenceKeys.length}`)
  assert.ok(referenceKeys.includes('Matches device language'))

  const packs: [string, Record<string, string>][] = [
    ['zh-TW', tw.MOBILE_ZH_TW],
    ['ja', ja.MOBILE_JA],
    ['ko', ko.MOBILE_KO],
    ['es', es.MOBILE_ES],
    ['fr', fr.MOBILE_FR],
    ['de', de.MOBILE_DE],
  ]

  for (const [locale, dict] of packs) {
    assert.deepEqual(Object.keys(dict).sort(), referenceKeys, `${locale} mobile key set mismatch`)
    for (const key of referenceKeys) {
      const value = dict[key]
      assert.equal(typeof value, 'string', `${locale}[${key}] must be string`)
      assert.ok(value.trim().length > 0, `${locale}[${key}] must be non-empty`)
      assert.deepEqual(
        placeholders(value),
        placeholders(key),
        `${locale}[${key}] placeholder mismatch: ${value}`,
      )
    }
  }

  const leaks: string[] = []
  for (const [key, value] of Object.entries(tw.MOBILE_ZH_TW)) {
    const converted = toTraditional(value)
    if (converted !== value) leaks.push(`${key}: ${value} -> ${converted}`)
    if (/[“”‘’]/.test(value)) leaks.push(`${key}: Mainland curly quote in ${value}`)
    if (/二維碼|標籤頁|許可權|這臺/.test(value)) leaks.push(`${key}: Mainland term in ${value}`)
  }
  assert.deepEqual(leaks, [], `Simplified/Mainland leaks in MOBILE_ZH_TW:\n${leaks.join('\n')}`)
})

test('hostText and localAgentHostText localize across all 8 locales on mobile', async ctx => {
  const prev = getLang()
  ctx.after(() => setLang(prev))

  const sampleHost = 'name is required'
  const sampleLocal = 'the saved local agent session could not be resumed'
  const sampleSeam = 'Antigravity did not switch to the model m: Model not supported.'

  setLang('en')
  assert.equal(hostText(sampleHost), sampleHost)
  assert.equal(localAgentHostText(sampleLocal), sampleLocal)

  for (const locale of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de'] as LocaleId[]) {
    setLang(locale)
    await ensureLang(locale)
    assert.equal(resolvedLang(), locale)
    assert.notEqual(hostText(sampleHost), sampleHost, `${locale} hostText did not translate`)
    assert.notEqual(localAgentHostText(sampleLocal), sampleLocal, `${locale} localAgentHostText did not translate`)
    const seam = localAgentHostText(sampleSeam)
    assert.notEqual(seam, sampleSeam, `${locale} localAgentHostText seam did not translate`)
    assert.doesNotMatch(seam, /\.\.|。。/, `${locale} doubled period: ${seam}`)

    // Verbatim stderr/provider punctuation (..., ../foo, a..b) must stay intact.
    const verbatim = localAgentHostText('Antigravity did not switch to the model m: wait... see ../foo (a..b).')
    assert.ok(verbatim.includes('wait... see ../foo (a..b)'), `${locale} mutated verbatim punctuation: ${verbatim}`)
    assert.doesNotMatch(verbatim, /\(a\.\.b\)[.。]{2}/, `${locale} doubled seam period: ${verbatim}`)
  }
})

test('Hermes-safe explicit date and weekday labels work across all 8 locales', async ctx => {
  const prev = getLang()
  ctx.after(() => setLang(prev))

  const now = new Date(2026, 4, 10, 15, 0).getTime() // Sun May 10, 2026
  const earlier = new Date(2026, 0, 5, 14, 5).getTime() // Mon Jan 5, 2026 14:05
  const today = new Date(2026, 4, 10, 9, 30).getTime()

  const expectedDay: Record<LocaleId, string> = {
    en: 'January 5',
    zh: '1月5日',
    'zh-TW': '1月5日',
    ja: '1月5日',
    ko: '1월 5일',
    es: '5 de enero',
    fr: '5 janvier',
    de: '5. Januar',
  }
  const expectedIsoMon: Record<LocaleId, string> = {
    en: 'Mon',
    zh: '一',
    'zh-TW': '一',
    ja: '月',
    ko: '월',
    es: 'lun',
    fr: 'lun.',
    de: 'Mo.',
  }
  const expectedWeekly: Record<LocaleId, string> = {
    en: 'Every Mon, Wed at 09:00',
    zh: '每周一、周三 09:00',
    'zh-TW': '每週一、週三 09:00',
    ja: '毎週月、水 09:00',
    ko: '매주 월, 수 09:00',
    es: 'Cada lun, mié a las 09:00',
    fr: 'Chaque lun., mer. à 09:00',
    de: 'Jeden Mo., Mi. um 09:00',
  }

  for (const locale of SUPPORTED_LOCALES as readonly LocaleId[]) {
    setLang(locale)
    await ensureLang(locale)
    assert.equal(dayLabel(earlier), expectedDay[locale], `${locale} dayLabel`)
    assert.equal(timeLabel(earlier), `${expectedDay[locale]} 14:05`, `${locale} timeLabel`)
    assert.equal(weekdayShort(1), expectedIsoMon[locale], `${locale} weekdayShort(1)`)
    assert.equal(
      t('Every {days} at {time}', { days: weekdayList([1, 3]), time: '09:00' }),
      expectedWeekly[locale],
      `${locale} weekly schedule copy`,
    )
    assert.equal(messageClock(today, now), '9:30', `${locale} messageClock today`)
    const stamp = clockLabel(earlier, now)
    assert.ok(stamp.includes('14:05'), `${locale} clockLabel includes time: ${stamp}`)
    if (locale !== 'en') {
      assert.notEqual(stamp, 'Mon, Jan 5 14:05', `${locale} clockLabel should not fall back to English`)
    }
  }
})

test('mobile locale terminology consistency and singular unread copy', async ctx => {
  const prev = getLang()
  ctx.after(() => setLang(prev))

  setLang('zh-TW')
  await ensureLang('zh-TW')
  assert.equal(t('Open team list'), '開啟團隊列表')
  assert.equal(t('Close team list'), '關閉團隊列表')
  assert.equal(t('Download mirror'), '下載鏡像')
  assert.equal(t('Mirror address must start with https://'), '鏡像地址必須以 https:// 開頭')

  setLang('ja')
  await ensureLang('ja')
  assert.match(t("This is the phone app's code. In Settings → Phone on the computer, use Open in a browser or Copy browser link."), /設定 → スマートフォン.*ブラウザーで開く.*ブラウザーのリンクをコピー/)
  assert.equal(t('Forget {name}?', { name: 'Office PC' }), 'Office PC を忘れますか？')
  assert.equal(t('Tap again to forget'), 'もう一度タップして忘れる')

  setLang('de')
  await ensureLang('de')
  assert.equal(t('Ask memory'), 'Gedächtnis fragen')

  setLang('es')
  await ensureLang('es')
  assert.equal(t('Use Full access?'), '¿Usar Acceso total?')
  assert.match(t('Members with Full access can edit files and run commands without asking.'), /Acceso total/)
  assert.equal(t('1 new'), '1 nuevo')
  assert.equal(t('{count} new', { count: 3 }), '3 nuevos')
  assert.match(t('Use wss:// for the Server. On Android, ws:// is only for private, IPv4 link-local, or loopback addresses on trusted networks.'), /bucle local/)

  setLang('fr')
  await ensureLang('fr')
  assert.equal(t('1 new'), '1 nouveau')
  assert.equal(t('{count} new', { count: 3 }), '3 nouveaux')
  assert.equal(t('In-app banners'), 'Bannières dans l’application')
  assert.equal(t('Replies channel'), 'Canal « Réponses et tâches terminées »')
  assert.equal(
    hostText('  No model is available yet. Add one in Settings.\n'),
    hostText('No model is available yet. Add one in Settings.'),
  )
  assert.notEqual(
    hostText('  No model is available yet. Add one in Settings.\n'),
    '  No model is available yet. Add one in Settings.\n',
  )
  assert.equal(hostText('  Settings  '), hostText('Settings'))
})

test('cold-start selectLang(system) failure preserves system pref while falling back display to en', async ctx => {
  const { registerHooks } = await import('node:module')
  const origDateTimeFormat = Intl.DateTimeFormat
  const fakeDtf = function () {
    return { resolvedOptions: () => ({ locale: 'ja-JP' }) }
  } as unknown as typeof Intl.DateTimeFormat
  Intl.DateTimeFormat = fakeDtf
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('/locales/ja.ts') || specifier.endsWith('/locales/ja.js')) {
        return { url: 'mock:fail-ja-pack', shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:fail-ja-pack') {
        throw new Error('offline chunk load failed')
      }
      return nextLoad(url, context)
    },
  })
  ctx.after(() => {
    Intl.DateTimeFormat = origDateTimeFormat
    hooks.deregister()
  })

  const fresh = await import(`./i18n.ts?cold-start-fail=${Date.now()}`) as typeof import('./i18n.ts')
  assert.equal(fresh.getLang(), 'system')
  assert.equal(fresh.resolvedLang(), 'en')
  await assert.rejects(() => fresh.selectLang('system'), /offline chunk load failed/)
  assert.equal(fresh.getLang(), 'system', 'cold-start failure must keep persisted system preference instead of mutating to en')
  assert.equal(fresh.resolvedLang(), 'en', 'display locale must still fall back to en while pack is unloaded')
  assert.deepEqual(fresh.getLangLoadError(), {
    pref: 'system',
    locale: 'ja',
    message: 'offline chunk load failed',
  })
})

test('refreshNativeLocaleChannels skips Android sync while selectLang or persist is in flight or failed', async ctx => {
  const { registerHooks } = await import('node:module')
  const calls: string[] = []
  const state = {
    inFlight: false,
    error: null as { pref: string; locale: string; message: string } | null,
    persistInFlight: false,
    persistError: null as { id: string; message: string } | null,
    lang: 'system',
  }
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === 'react-native' ||
        specifier === '../store.ts' ||
        specifier === '../ui/i18n.ts' ||
        specifier === '../screens/language-persist.ts' ||
        specifier === './context.tsx' ||
        specifier === './live-activity-native' ||
        specifier === './notifications-native'
      ) {
        return { url: `mock:la-bridge:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:la-bridge:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const Platform = { OS: 'android' }; export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) }`,
        }
      }
      if (url === 'mock:la-bridge:../store.ts') {
        return { format: 'module', shortCircuit: true, source: `export const onPrefsChange = () => () => {}; export const readPrefs = async () => ({})` }
      }
      if (url === 'mock:la-bridge:../ui/i18n.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const getLang = () => globalThis.__laLocaleState.lang
            export const resolvedLang = () => globalThis.__laLocaleState.lang === 'system' ? 'en' : globalThis.__laLocaleState.lang
            export const isSelectLangInFlight = () => globalThis.__laLocaleState.inFlight
            export const getLangLoadError = () => globalThis.__laLocaleState.error
            export const onLangChange = () => () => {}
            export const t = (s) => s
            export const withResolvedLocale = (_locale, fn) => fn()
          `,
        }
      }
      if (url === 'mock:la-bridge:../screens/language-persist.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const isLanguagePersistInFlight = () => globalThis.__laLocaleState.persistInFlight
            export const readPersistError = () => globalThis.__laLocaleState.persistError
          `,
        }
      }
      if (url === 'mock:la-bridge:./context.tsx') {
        return { format: 'module', shortCircuit: true, source: `export const useTeam = () => ({ team: null, computer: null })` }
      }
      if (url === 'mock:la-bridge:./live-activity-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const clearNativeLiveActivity = async () => false
            export const getNativeLiveActivityStatus = async () => null
            export const isNativeLiveActivityAvailable = () => false
            export const updateNativeLiveActivity = async () => false
          `,
        }
      }
      if (url === 'mock:la-bridge:./notifications-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const clearIosBadge = async () => {}
            export const refreshNotificationChannels = async (locale) => { globalThis.__laChannelCalls.push(locale) }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  ;(globalThis as any).__laLocaleState = state
  ;(globalThis as any).__laChannelCalls = calls
  ctx.after(() => {
    hooks.deregister()
    delete (globalThis as any).__laLocaleState
    delete (globalThis as any).__laChannelCalls
  })

  const bridge = await import(`../team/live-activity-bridge.ts?locale-guard=${Date.now()}`) as typeof import('../team/live-activity-bridge.ts')

  // In-flight cold-start selection must not push fallback 'auto' to Android.
  state.inFlight = true
  await bridge.refreshNativeLocaleChannels()
  assert.deepEqual(calls, [])

  // Failed cold-start selection leaves langLoadError non-null and must not overwrite KEY_LOCALE with 'auto'.
  state.inFlight = false
  state.error = { pref: 'ja', locale: 'ja', message: 'offline' }
  await bridge.refreshNativeLocaleChannels()
  assert.deepEqual(calls, [])

  // In-flight or failed SecureStore persist must not overwrite Android KEY_LOCALE prematurely.
  state.error = null
  state.lang = 'ja'
  state.persistInFlight = true
  await bridge.refreshNativeLocaleChannels()
  assert.deepEqual(calls, [])

  state.persistInFlight = false
  state.persistError = { id: 'ja', message: 'keychain unavailable' }
  await bridge.refreshNativeLocaleChannels()
  assert.deepEqual(calls, [])

  // Once selection and persistence settle cleanly, refreshNativeLocaleChannels syncs the committed pref.
  state.persistError = null
  await bridge.refreshNativeLocaleChannels()
  assert.deepEqual(calls, ['ja'])
})

test('refreshSystemLang detects loaded-to-loaded system locale switch and notifies listeners', async ctx => {
  const origDateTimeFormat = Intl.DateTimeFormat
  let currentSystemLocale = 'en-US'
  Intl.DateTimeFormat = function () {
    return { resolvedOptions: () => ({ locale: currentSystemLocale }) }
  } as unknown as typeof Intl.DateTimeFormat
  ctx.after(() => {
    Intl.DateTimeFormat = origDateTimeFormat
  })

  const fresh = await import(`./i18n.ts?loaded-to-loaded=${Date.now()}`) as typeof import('./i18n.ts')
  await fresh.selectLang('system')
  assert.equal(fresh.getLang(), 'system')
  assert.equal(fresh.resolvedLang(), 'en')

  let notifications = 0
  const off = fresh.onLangChange(() => { notifications++ })
  ctx.after(off)

  // No-op when system locale has not changed.
  assert.equal(fresh.refreshSystemLang(), null)
  assert.equal(notifications, 0)

  // Switch system locale from loaded 'en' to loaded 'zh'.
  currentSystemLocale = 'zh-CN'
  // resolvedLang() already sees 'zh', which previously hid the change from App.tsx.
  assert.equal(fresh.resolvedLang(), 'zh')
  const pending = fresh.refreshSystemLang()
  assert.notEqual(pending, null, 'refreshSystemLang must trigger even when the new system locale is already loaded')
  assert.equal(await pending, true)
  assert.equal(fresh.getLang(), 'system')
  assert.equal(fresh.resolvedLang(), 'zh')
  assert.equal(notifications, 1, 'onLangChange must fire so App.tsx remounts NavigationContainer and refreshes Android channels')

  // Subsequent resume without another system change is a no-op.
  assert.equal(fresh.refreshSystemLang(), null)
  assert.equal(notifications, 1)
})

test('system locale switch to unloaded failing pack preserves system pref when displayLocale is already set', async ctx => {
  const { registerHooks } = await import('node:module')
  const origDateTimeFormat = Intl.DateTimeFormat
  let currentSystemLocale = 'en-US'
  Intl.DateTimeFormat = function () {
    return { resolvedOptions: () => ({ locale: currentSystemLocale }) }
  } as unknown as typeof Intl.DateTimeFormat
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('/locales/ja.ts') || specifier.endsWith('/locales/ja.js')) {
        return { url: 'mock:fail-ja-runtime', shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:fail-ja-runtime') {
        throw new Error('network error loading ja')
      }
      return nextLoad(url, context)
    },
  })
  ctx.after(() => {
    Intl.DateTimeFormat = origDateTimeFormat
    hooks.deregister()
  })

  const fresh = await import(`./i18n.ts?system-switch-fail=${Date.now()}`) as typeof import('./i18n.ts')
  // Hydrate with 'system' -> 'en' so displayLocale is non-null ('en') and committedPref is 'system'.
  await fresh.selectLang('system')
  assert.equal(fresh.getLang(), 'system')
  assert.equal(fresh.resolvedLang(), 'en')

  // Switch OS language to unloaded 'ja-JP' and simulate foreground resume failing to load 'ja'.
  currentSystemLocale = 'ja-JP'
  const pending = fresh.refreshSystemLang()
  assert.notEqual(pending, null)
  await assert.rejects(() => pending!, /network error loading ja/)
  assert.equal(fresh.getLang(), 'system', 'failed selectLang(system) must preserve system pref instead of rewriting to displayLocale')
  assert.equal(fresh.resolvedLang(), 'en', 'display locale must keep falling back to previously loaded en')
  assert.deepEqual(fresh.getLangLoadError(), {
    pref: 'system',
    locale: 'ja',
    message: 'network error loading ja',
  })

  // Also verify setLang('system') error path preserves 'system'.
  await new Promise<void>(resolve => {
    const off = fresh.onLangChange(() => { off(); resolve() })
    fresh.setLang('system')
  })
  assert.equal(fresh.getLang(), 'system', 'failed setLang(system) must preserve system pref instead of rewriting to displayLocale')
  assert.equal(fresh.resolvedLang(), 'en')
})

test('abandoned manual selection error does not block refreshSystemLang when OS locale switches', async ctx => {
  const { registerHooks } = await import('node:module')
  const origDateTimeFormat = Intl.DateTimeFormat
  let currentSystemLocale = 'en-US'
  Intl.DateTimeFormat = function () {
    return { resolvedOptions: () => ({ locale: currentSystemLocale }) }
  } as unknown as typeof Intl.DateTimeFormat
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('/locales/de.ts') || specifier.endsWith('/locales/de.js')) {
        return { url: 'mock:fail-de-runtime', shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:fail-de-runtime') {
        throw new Error('offline loading de')
      }
      return nextLoad(url, context)
    },
  })
  ctx.after(() => {
    Intl.DateTimeFormat = origDateTimeFormat
    hooks.deregister()
  })

  const fresh = await import(`./i18n.ts?abandoned-manual-error=${Date.now()}`) as typeof import('./i18n.ts')
  await fresh.selectLang('system')
  assert.equal(fresh.getLang(), 'system')
  assert.equal(fresh.resolvedLang(), 'en')

  // User tries selecting unloaded 'de' offline, fails, and leaves LanguageSettings.
  await assert.rejects(() => fresh.selectLang('de'), /offline loading de/)
  assert.equal(fresh.getLang(), 'system')
  assert.deepEqual(fresh.getLangLoadError(), {
    pref: 'de',
    locale: 'de',
    message: 'offline loading de',
  })

  // Without an OS locale change, refreshSystemLang is a no-op and preserves the manual error banner.
  assert.equal(fresh.refreshSystemLang(), null)
  assert.equal(fresh.getLangLoadError()?.pref, 'de')

  // User switches OS language from English to Simplified Chinese and resumes the app.
  currentSystemLocale = 'zh-CN'
  const pending = fresh.refreshSystemLang()
  assert.notEqual(pending, null)
  assert.equal(await pending, true)
  assert.equal(fresh.getLang(), 'system')
  assert.equal(fresh.resolvedLang(), 'zh')
  assert.equal(fresh.getLangLoadError(), null, 'refreshSystemLang must clear stale abandoned manual error on commit')
})

test('selectLang for explicit unloaded locale matching OS locale emits a single notification with no premature system key', async ctx => {
  const origDateTimeFormat = Intl.DateTimeFormat
  Intl.DateTimeFormat = function () {
    return { resolvedOptions: () => ({ locale: 'ja-JP' }) }
  } as unknown as typeof Intl.DateTimeFormat
  ctx.after(() => {
    Intl.DateTimeFormat = origDateTimeFormat
  })

  const fresh = await import(`./i18n.ts?explicit-matches-os=${Date.now()}`) as typeof import('./i18n.ts')
  assert.equal(fresh.getLang(), 'system')
  assert.equal(fresh.isLangLoaded('ja'), false)

  const emitted: Array<{ key: string; inFlight: boolean }> = []
  const off = fresh.onLangChange(() => {
    emitted.push({
      key: `${fresh.getLang()}:${fresh.resolvedLang()}`,
      inFlight: fresh.isSelectLangInFlight(),
    })
  })
  ctx.after(off)

  // Also start a concurrent ensureLang('ja') while selectLang('ja') is in flight to verify
  // ensureLang() does not emit a premature 'system:ja' notification either.
  const sel = fresh.selectLang('ja')
  const ens = fresh.ensureLang('ja')
  const [committed, target] = await Promise.all([sel, ens])
  assert.equal(committed, true)
  assert.equal(target, 'ja')
  assert.deepEqual(emitted, [{ key: 'ja:ja', inFlight: false }])
})

test('listSeparator uses ideographic comma for zh, zh-TW, and ja and ASCII comma otherwise', () => {
  assert.equal(listSeparator('zh'), '、')
  assert.equal(listSeparator('zh-TW'), '、')
  assert.equal(listSeparator('ja'), '、')
  for (const locale of ['en', 'ko', 'es', 'fr', 'de'] as const) {
    assert.equal(listSeparator(locale), ', ', `expected ', ' for ${locale}`)
  }
})

test('selectLang clears isSelectLangInFlight before notifying onLangChange on load failure', async ctx => {
  const token = `select-fail-inflight-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './locales/fr.ts' && context.parentURL?.includes(token)) {
        return { url: `mock:fail-fr/${token}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === `mock:fail-fr/${token}`) {
        throw new Error('simulated chunk load failure')
      }
      return nextLoad(url, context)
    },
  })
  ctx.after(() => hooks.deregister())

  const fresh = await import(`./i18n.ts?${token}`) as typeof import('./i18n.ts')
  let inFlightDuringNotify: boolean | null = null
  const off = fresh.onLangChange(() => {
    inFlightDuringNotify = fresh.isSelectLangInFlight()
  })
  ctx.after(off)

  await assert.rejects(fresh.selectLang('fr'), /simulated chunk load failure/)
  assert.equal(inFlightDuringNotify, false, 'isSelectLangInFlight must already be false when onLangChange runs on error')
  assert.equal(fresh.isSelectLangInFlight(), false)
  assert.equal(fresh.getLangLoadError()?.pref, 'fr')
})





