import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SETTINGS_GROUPS, canonicalPage, settingsPageInfo } from '../src/client/settings-directory.js'

test('settings directory groups and aliases match the Settings router', () => {
  assert.deepEqual(settingsPageInfo('connectors'), { group: 'Extensions', section: 'Connectors', icon: 'plugins' })
  assert.deepEqual(settingsPageInfo('plugins'), { group: 'Extensions', section: 'Plugins', icon: 'plugins' })
  assert.deepEqual(settingsPageInfo('voice'), { group: 'General', section: 'Voice', icon: 'general' })
  assert.deepEqual(settingsPageInfo('im'), { group: 'Connect', section: 'IM', icon: 'connectors' })

  assert.equal(canonicalPage('team'), 'bots')
  assert.equal(canonicalPage('extensions'), 'plugins')
  assert.equal(canonicalPage('connect'), 'im')
  assert.equal(canonicalPage('tools'), 'computer')
  assert.equal(canonicalPage('guide'), 'overview')
  assert.equal(canonicalPage('models', { hasProviders: false }), 'bot-models')

  const pageIds = new Set(SETTINGS_GROUPS.flatMap(group => group.pages.map(([id]) => id)))
  for (const alias of ['team', 'extensions', 'connect', 'tools', 'guide']) {
    assert.ok(pageIds.has(canonicalPage(alias)), `${alias} resolves to a listed settings page`)
  }
  assert.equal(SETTINGS_GROUPS.find(group => group.id === 'plugins').pages.some(([id]) => id === 'connectors'), true)
  assert.equal(SETTINGS_GROUPS.find(group => group.id === 'connect').pages.some(([id]) => id === 'connectors'), false)
})
