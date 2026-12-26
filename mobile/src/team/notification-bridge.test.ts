import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'

let hooks: ReturnType<typeof registerHooks> | undefined
let bridge: typeof import('./notification-bridge.ts')
let i18n: typeof import('../ui/i18n.ts')

interface BridgeMocks {
  prefs: Record<string, string>
  bgConfigs: { mode: string; title: string; subtitle: string }[]
  statusTexts: string[]
}

const mocks: BridgeMocks = {
  prefs: { notifyEnabled: 'on', notifyBgMode: 'instant' },
  bgConfigs: [],
  statusTexts: [],
}

before(async () => {
  ;(globalThis as any).__nbMocks = mocks
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === 'react-native'
        || specifier === '../store.ts'
        || specifier === './notifications-native'
        || specifier === './notice-cursor-store.ts'
      ) {
        return { url: `mock:nb:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:nb:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Platform = { OS: 'android' }
            export const AppState = { currentState: 'active' }
          `,
        }
      }
      if (url === 'mock:nb:../store.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const readPrefs = async () => ({ ...globalThis.__nbMocks.prefs })
            export const listComputers = async () => ({ activeId: null, computers: [] })
          `,
        }
      }
      if (url === 'mock:nb:./notifications-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const isAndroidNotificationsAvailable = () => true
            export const isIosNotificationsAvailable = () => false
            export const ensureNotificationChannels = async () => true
            export const setBackgroundDeliveryConfig = async (cfg) => {
              globalThis.__nbMocks.bgConfigs.push(cfg)
              return true
            }
            export const updateBackgroundStatusText = async (text) => {
              globalThis.__nbMocks.statusTexts.push(text)
            }
            export const postNativeNotification = async () => true
            export const postIosLocalNotification = async () => true
            export const cancelNotificationTag = async () => {}
            export const cancelIosLocalNotifications = async () => {}
            export const getBackgroundStatus = async () => null
          `,
        }
      }
      if (url === 'mock:nb:./notice-cursor-store.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const recordNoticeSeen = async () => true`,
        }
      }
      return nextLoad(url, context)
    },
  })
  i18n = await import('../ui/i18n.ts')
  bridge = await import('./notification-bridge.ts')
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__nbMocks
})

test('refreshBackgroundSubtitle preserves disconnected Reconnecting copy across language switches without calling setBackgroundDeliveryConfig', async () => {
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.bgConfigs = []
  mocks.statusTexts = []

  i18n.setLang('en')
  await i18n.ensureLang('en')
  await bridge.applyBackgroundDeliveryPrefs('Studio', 'host-studio')
  assert.equal(mocks.bgConfigs.length, 1)
  assert.equal(mocks.bgConfigs[0].subtitle, 'Connected to Studio')

  // Connection drops -> Reconnecting…
  bridge.setForegroundLinkOnline('host-studio', false)
  await bridge.syncBackgroundConnectionSubtitle(false, 'Studio')
  assert.equal(mocks.statusTexts.at(-1), 'Reconnecting…')

  // Switch language to Japanese while still disconnected: must stay Reconnecting in ja,
  // and must NOT re-call setBackgroundDeliveryConfig.
  i18n.setLang('ja')
  await i18n.ensureLang('ja')
  await bridge.refreshBackgroundSubtitle('Studio', 'host-studio')
  assert.equal(mocks.bgConfigs.length, 1)
  assert.equal(mocks.statusTexts.at(-1), i18n.t('Reconnecting…'))
  assert.notEqual(mocks.statusTexts.at(-1), i18n.t('Connected to {name}', { name: 'Studio' }))

  // Connection recovers -> Connected to Studio in ja.
  bridge.setForegroundLinkOnline('host-studio', true)
  await bridge.syncBackgroundConnectionSubtitle(true, 'Studio')
  assert.equal(mocks.statusTexts.at(-1), i18n.t('Connected to {name}', { name: 'Studio' }))

  // Switch language to Spanish while connected -> Connected to Studio in es.
  i18n.setLang('es')
  await i18n.ensureLang('es')
  await bridge.refreshBackgroundSubtitle('Studio', 'host-studio')
  assert.equal(mocks.bgConfigs.length, 1)
  assert.equal(mocks.statusTexts.at(-1), i18n.t('Connected to {name}', { name: 'Studio' }))
})

test('refreshBackgroundSubtitle is a no-op when background mode is not instant', async () => {
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'periodic' }
  mocks.statusTexts = []

  i18n.setLang('en')
  await i18n.ensureLang('en')
  await bridge.refreshBackgroundSubtitle('Studio', 'host-studio')
  assert.equal(mocks.statusTexts.length, 0)
})
