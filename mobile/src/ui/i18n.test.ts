import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ZH as DESKTOP_ZH } from '../../../ds-bot/src/client/locales/zh.js'
import { MOBILE_SENSE, MOBILE_ZH, setLang, t } from './i18n.ts'

test('MOBILE_ZH contains no non-MOBILE_SENSE keys that duplicate desktop ZH', () => {
  const shadowed = Object.keys(MOBILE_ZH).filter(
    key => Object.hasOwn(DESKTOP_ZH, key) && !MOBILE_SENSE.has(key),
  )
  assert.deepEqual(
    shadowed,
    [],
    `Remove shadowed duplicate keys from MOBILE_ZH (already provided by desktop ZH): ${shadowed.join(', ')}`,
  )
})

test('every MOBILE_SENSE override exists in both MOBILE_ZH and desktop ZH', () => {
  for (const key of MOBILE_SENSE) {
    assert.ok(Object.hasOwn(MOBILE_ZH, key), `MOBILE_SENSE key missing from MOBILE_ZH: ${key}`)
    assert.ok(Object.hasOwn(DESKTOP_ZH, key), `MOBILE_SENSE key missing from desktop ZH: ${key}`)
  }
})

test('mobile t() resolves desktop ZH keys, mobile-unique keys, and MOBILE_SENSE overrides', () => {
  const prev = 'system' as const
  setLang('zh')
  try {
    // Desktop key inherited from ZH without duplication in MOBILE_ZH.
    assert.equal(Object.hasOwn(MOBILE_ZH, 'Settings'), false)
    assert.equal(t('Settings'), '设置')

    // Mobile-unique key resolved from MOBILE_ZH.
    assert.equal(Object.hasOwn(DESKTOP_ZH, 'Allow a secret'), false)
    assert.equal(t('Allow a secret'), '允许使用密钥')

    // MOBILE_SENSE override takes precedence over desktop ZH.
    assert.equal(t('New'), MOBILE_ZH.New)
    assert.equal(t('Back'), MOBILE_ZH.Back)
    assert.notEqual(MOBILE_ZH.New, DESKTOP_ZH.New)
  } finally {
    setLang(prev)
  }
})
