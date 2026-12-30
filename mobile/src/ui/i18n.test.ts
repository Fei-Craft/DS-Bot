import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ZH as DESKTOP_ZH_RAW } from '../../../ds-bot/src/client/locales/zh.js'
import { MOBILE_SENSE, MOBILE_ZH, setLang, t } from './i18n.ts'

const DESKTOP_ZH = DESKTOP_ZH_RAW as Record<string, string>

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

test('every MOBILE_SENSE override exists in both MOBILE_ZH and desktop ZH with a distinct translation', () => {
  for (const key of MOBILE_SENSE) {
    assert.ok(Object.hasOwn(MOBILE_ZH, key), `MOBILE_SENSE key missing from MOBILE_ZH: ${key}`)
    assert.ok(Object.hasOwn(DESKTOP_ZH, key), `MOBILE_SENSE key missing from desktop ZH: ${key}`)
    assert.notEqual(
      MOBILE_ZH[key],
      DESKTOP_ZH[key],
      `MOBILE_SENSE key has identical translation to desktop ZH (remove override): ${key}`,
    )
  }
})

test('mobile t() resolves desktop ZH keys, mobile-unique keys, and MOBILE_SENSE overrides', () => {
  const prev = 'system' as const
  setLang('zh')
  try {
    // Desktop keys inherited from ZH without duplication in MOBILE_ZH.
    assert.equal(Object.hasOwn(MOBILE_ZH, 'Settings'), false)
    assert.equal(t('Settings'), '设置')
    assert.equal(Object.hasOwn(MOBILE_ZH, 'Approval'), false)
    assert.equal(t('Approval'), '审批')

    // Mobile-unique key resolved from MOBILE_ZH.
    assert.equal(Object.hasOwn(DESKTOP_ZH, 'Allow a secret'), false)
    assert.equal(t('Allow a secret'), '允许使用密钥')

    // MOBILE_SENSE overrides take precedence over desktop ZH.
    assert.equal(t('New'), '新建')
    assert.equal(t('Back'), '返回')
    assert.equal(t('Files'), '文件')
    assert.equal(t('Private'), '私有')
    assert.equal(t('Active'), '已启用')
    assert.equal(t('Blocked'), '已拦截')
    assert.equal(t('View'), '查看')
    assert.equal(t('Question'), '提问')
    assert.equal(t('Status'), '状态')
    assert.equal(t('Steps'), '步数')
    assert.equal(t('Side chat'), '旁聊')
    assert.equal(t('Close side chat'), '关闭旁聊')
    assert.equal(t('Team workspace'), '团队工作区')
    assert.equal(t('Month'), '本月')
    assert.equal(t('Instructions'), '指令')
    assert.equal(t('System'), '跟随系统')
    assert.equal(t('On'), '开启')
    assert.equal(t('Off'), '关闭')
    assert.equal(t('Everyone'), '全体轮流')
    assert.equal(t('Not installed'), '未安装分发器')
  } finally {
    setLang(prev)
  }
})
