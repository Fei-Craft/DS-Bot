import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BackgroundStatus } from '../team/notifications-native.ts'
import {
  deriveUnifiedPushView,
  evaluateAndroidRefreshSync,
  requestOrOpenNotificationPermission,
  selectBackgroundDeliveryMode,
  type PermissionRequestDeps,
} from './notifications-settings-controller.ts'

const translate = (key: string) => key

function makePermissionDeps(events: string[], result: string | null = 'granted'): PermissionRequestDeps {
  return {
    requestAndroidPostNotifications: async () => {
      events.push('request-android')
      return result
    },
    grantedResult: 'granted',
    neverAskAgainResult: 'never_ask_again',
    setGranted: value => events.push(`setGranted:${value}`),
    applyBackgroundDeliveryPrefs: async name => { events.push(`applyBg:${name ?? ''}`) },
    refreshStatus: (sync, fresh) => events.push(`refresh:${sync}:${fresh}`),
    openNotificationChannelSettings: async channel => {
      events.push(`channel:${channel ?? 'root'}`)
      return true
    },
    openSystemSettings: async () => { events.push('system-settings') },
    requestIosNotificationPermission: async () => { events.push('request-ios') },
  }
}

test('requestOrOpenNotificationPermission handles Android SDK 33+ GRANTED, NEVER_ASK_AGAIN, DENIED, and SDK < 33 fallback', async () => {
  const grantedEvents: string[] = []
  assert.equal(
    await requestOrOpenNotificationPermission(
      { isAndroid: true, isIos: false, androidSdk: 34, granted: false, iosPerm: null, computerName: 'Mac' },
      makePermissionDeps(grantedEvents, 'granted'),
    ),
    'android-granted',
  )
  assert.deepEqual(grantedEvents, ['request-android', 'setGranted:true', 'applyBg:Mac', 'refresh:false:true'])

  const neverAskEvents: string[] = []
  assert.equal(
    await requestOrOpenNotificationPermission(
      { isAndroid: true, isIos: false, androidSdk: 33, granted: false, iosPerm: null, computerName: 'Mac' },
      makePermissionDeps(neverAskEvents, 'never_ask_again'),
    ),
    'android-never-ask-again',
  )
  assert.deepEqual(neverAskEvents, ['request-android', 'channel:root'])

  const neverAskFallbackEvents: string[] = []
  const neverAskFallbackDeps = makePermissionDeps(neverAskFallbackEvents, 'never_ask_again')
  neverAskFallbackDeps.openNotificationChannelSettings = async () => false
  assert.equal(
    await requestOrOpenNotificationPermission(
      { isAndroid: true, isIos: false, androidSdk: 33, granted: false, iosPerm: null, computerName: 'Mac' },
      neverAskFallbackDeps,
    ),
    'android-never-ask-again',
  )
  assert.deepEqual(neverAskFallbackEvents, ['request-android', 'system-settings'])

  const deniedEvents: string[] = []
  assert.equal(
    await requestOrOpenNotificationPermission(
      { isAndroid: true, isIos: false, androidSdk: 33, granted: undefined, iosPerm: null, computerName: 'Mac' },
      makePermissionDeps(deniedEvents, 'denied'),
    ),
    'android-denied',
  )
  assert.deepEqual(deniedEvents, ['request-android', 'refresh:false:true'])

  // SDK < 33 or already granted opens channel settings and falls back to Linking.openSettings if channel settings return false or reject.
  const fallbackFalseEvents: string[] = []
  const fallbackFalseDeps = makePermissionDeps(fallbackFalseEvents)
  fallbackFalseDeps.openNotificationChannelSettings = async () => false
  assert.equal(
    await requestOrOpenNotificationPermission(
      { isAndroid: true, isIos: false, androidSdk: 31, granted: true, iosPerm: null, computerName: 'Mac' },
      fallbackFalseDeps,
    ),
    'android-channel-settings',
  )
  assert.deepEqual(fallbackFalseEvents, ['system-settings'])

  const fallbackRejectEvents: string[] = []
  const fallbackRejectDeps = makePermissionDeps(fallbackRejectEvents)
  fallbackRejectDeps.openNotificationChannelSettings = async () => { throw new Error('unavailable') }
  assert.equal(
    await requestOrOpenNotificationPermission(
      { isAndroid: true, isIos: false, androidSdk: 31, granted: true, iosPerm: null, computerName: 'Mac' },
      fallbackRejectDeps,
    ),
    'android-channel-settings',
  )
  assert.deepEqual(fallbackRejectEvents, ['system-settings'])

  // Both channel settings and system settings rejecting must still resolve cleanly on Android.
  const doubleRejectEvents: string[] = []
  const doubleRejectDeps = makePermissionDeps(doubleRejectEvents, 'never_ask_again')
  doubleRejectDeps.openNotificationChannelSettings = async () => { throw new Error('channel unavailable') }
  doubleRejectDeps.openSystemSettings = async () => { doubleRejectEvents.push('system-settings-fail'); throw new Error('settings unavailable') }
  assert.equal(
    await requestOrOpenNotificationPermission(
      { isAndroid: true, isIos: false, androidSdk: 33, granted: false, iosPerm: null, computerName: 'Mac' },
      doubleRejectDeps,
    ),
    'android-never-ask-again',
  )
  assert.equal(
    await requestOrOpenNotificationPermission(
      { isAndroid: true, isIos: false, androidSdk: 31, granted: true, iosPerm: null, computerName: 'Mac' },
      doubleRejectDeps,
    ),
    'android-channel-settings',
  )
  assert.deepEqual(doubleRejectEvents, ['request-android', 'system-settings-fail', 'system-settings-fail'])

  // iOS undetermined requests permission; denied opens system settings.
  const iosAskEvents: string[] = []
  assert.equal(
    await requestOrOpenNotificationPermission(
      { isAndroid: false, isIos: true, androidSdk: 0, granted: undefined, iosPerm: 'undetermined', computerName: undefined },
      makePermissionDeps(iosAskEvents),
    ),
    'ios-requested',
  )
  assert.deepEqual(iosAskEvents, ['request-ios', 'refresh:false:true'])

  const iosSettingsEvents: string[] = []
  assert.equal(
    await requestOrOpenNotificationPermission(
      { isAndroid: false, isIos: true, androidSdk: 0, granted: undefined, iosPerm: 'denied', computerName: undefined },
      makePermissionDeps(iosSettingsEvents),
    ),
    'ios-settings',
  )
  assert.deepEqual(iosSettingsEvents, ['system-settings'])
})

test('evaluateAndroidRefreshSync and selectBackgroundDeliveryMode coordinate permission prompts and background sync', async () => {
  assert.deepEqual(evaluateAndroidRefreshSync(true, false, true, true), {
    nowAllowed: true,
    shouldSync: true,
    nextPrevAllowed: true,
  })
  assert.deepEqual(evaluateAndroidRefreshSync(true, true, true, true), {
    nowAllowed: true,
    shouldSync: false,
    nextPrevAllowed: true,
  })
  assert.deepEqual(evaluateAndroidRefreshSync(true, false, true, false), {
    nowAllowed: false,
    shouldSync: false,
    nextPrevAllowed: false,
  })

  const steps: string[] = []
  await selectBackgroundDeliveryMode(
    'instant',
    { granted: false, notificationsEnabled: true },
    {
      requestOrOpenPermission: async () => { steps.push('ask-perm') },
      updatePref: async (patch, syncBg) => { steps.push(`pref:${patch.notifyBgMode}:${syncBg}`) },
    },
  )
  assert.deepEqual(steps, ['ask-perm', 'pref:instant:true'])

  steps.length = 0
  await selectBackgroundDeliveryMode(
    'off',
    { granted: false, notificationsEnabled: false },
    {
      requestOrOpenPermission: async () => { steps.push('ask-perm') },
      updatePref: async (patch, syncBg) => { steps.push(`pref:${patch.notifyBgMode}:${syncBg}`) },
    },
  )
  assert.deepEqual(steps, ['pref:off:true'])
})

test('deriveUnifiedPushView derives all UnifiedPush status states and host support notes', () => {
  const baseBg: BackgroundStatus = {
    notificationsEnabled: true,
    ignoringBattery: false,
    serviceRunning: false,
    jobScheduled: false,
    mode: 'off',
    unifiedPushDistributors: [],
    unifiedPushDistributor: null,
    unifiedPushEndpoint: null,
    unifiedPushError: null,
  }

  const none = deriveUnifiedPushView({ bgStatus: baseBg, online: true, hostCapabilities: ['push-register'], hostSyncState: 'idle' }, translate)
  assert.equal(none.statusText, 'Not installed')
  assert.equal(none.canPickDistributor, false)

  const installedOff = deriveUnifiedPushView({
    bgStatus: { ...baseBg, unifiedPushDistributors: [{ packageName: 'org.ntfy', label: 'ntfy' }] },
    online: true,
    hostCapabilities: ['push-register'],
    hostSyncState: 'idle',
  }, translate)
  assert.equal(installedOff.statusText, 'Off')
  assert.equal(installedOff.canPickDistributor, true)

  const connecting = deriveUnifiedPushView({
    bgStatus: { ...baseBg, unifiedPushDistributors: [{ packageName: 'org.ntfy', label: 'ntfy' }], unifiedPushDistributor: 'org.ntfy' },
    online: true,
    hostCapabilities: ['push-register'],
    hostSyncState: 'idle',
  }, translate)
  assert.equal(connecting.statusText, 'Connecting…')

  const synced = deriveUnifiedPushView({
    bgStatus: {
      ...baseBg,
      unifiedPushDistributors: [{ packageName: 'org.ntfy', label: 'ntfy' }],
      unifiedPushDistributor: 'org.ntfy',
      unifiedPushEndpoint: 'https://ntfy.sh/topic',
    },
    online: true,
    hostCapabilities: ['push-register'],
    hostSyncState: 'synced',
  }, translate)
  assert.equal(synced.upSynced, true)
  assert.equal(synced.statusText, 'ntfy')
  assert.equal(synced.statusTone, 'ok')
  assert.equal(synced.showUpdateHostNote, false)

  const unsupportedHost = deriveUnifiedPushView({
    bgStatus: { ...baseBg, unifiedPushEndpoint: 'https://ntfy.sh/topic' },
    online: true,
    hostCapabilities: [],
    hostSyncState: 'idle',
  }, translate)
  assert.equal(unsupportedHost.statusText, 'Pending sync')
  assert.equal(unsupportedHost.showUpdateHostNote, true)

  const failedHost = deriveUnifiedPushView({
    bgStatus: { ...baseBg, unifiedPushEndpoint: 'https://ntfy.sh/topic' },
    online: true,
    hostCapabilities: ['push-register'],
    hostSyncState: 'failed',
  }, translate)
  assert.equal(failedHost.statusText, 'Failed')
  assert.equal(failedHost.statusTone, 'danger')

  // Stale unifiedPushError while an endpoint exists and hostSyncState is not failed must not show danger tone.
  const pendingWithStaleError = deriveUnifiedPushView({
    bgStatus: { ...baseBg, unifiedPushEndpoint: 'https://ntfy.sh/topic', unifiedPushError: 'transient error' },
    online: true,
    hostCapabilities: ['push-register'],
    hostSyncState: 'idle',
  }, translate)
  assert.equal(pendingWithStaleError.statusText, 'Pending sync')
  assert.equal(pendingWithStaleError.statusTone, 'muted')

  // Missing endpoint with unifiedPushError resolves to Failed with danger tone.
  const distributorError = deriveUnifiedPushView({
    bgStatus: { ...baseBg, unifiedPushError: 'registration failed' },
    online: true,
    hostCapabilities: ['push-register'],
    hostSyncState: 'idle',
  }, translate)
  assert.equal(distributorError.statusText, 'Failed')
  assert.equal(distributorError.statusTone, 'danger')
})
