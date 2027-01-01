import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  didBootDeepLinkSelectComputer,
  isForegroundAppState,
  isReleaseNotesShellReady,
  resolveBootDeepLink,
  runReleaseNotesCheck,
  shouldApplyAndroidBackgroundDelivery,
  syncAndroidAppState,
  type BootDeepLinkDeps,
} from './app-boot.ts'
import type { SavedComputer } from './store.ts'
import { parseOpenChatUrl } from './team/notifications.ts'

const savedComputer: SavedComputer = {
  server: 'wss://relay.example/v1/link',
  hostDeviceId: 'host-1',
  hostKey: 'k'.repeat(43),
  name: 'Workstation',
}

test('syncAndroidAppState stops background work on foreground transitions and ignores native errors', async () => {
  const calls: string[] = []
  const uiStates: [boolean, boolean][] = []

  assert.equal(isForegroundAppState('active'), true)
  assert.equal(isForegroundAppState('unknown'), true)
  assert.equal(isForegroundAppState('background'), false)
  assert.equal(isForegroundAppState('inactive'), false)

  await syncAndroidAppState('active', {
    stopHeadlessKeepalive: () => calls.push('keepalive'),
    stopBackgroundSync: () => calls.push('sync'),
    setNativeUiState: async (mounted, foreground) => {
      uiStates.push([mounted, foreground])
    },
  })
  assert.deepEqual(calls, ['keepalive', 'sync'])
  assert.deepEqual(uiStates, [[true, true]])

  calls.length = 0
  await syncAndroidAppState('background', {
    stopHeadlessKeepalive: () => calls.push('keepalive'),
    stopBackgroundSync: () => calls.push('sync'),
    setNativeUiState: async (mounted, foreground) => {
      uiStates.push([mounted, foreground])
      throw new Error('native unavailable')
    },
  })
  assert.deepEqual(calls, [])
  assert.deepEqual(uiStates, [[true, true], [true, false]])
})

test('resolveBootDeepLink routes pairing, cloud auth callbacks, and open-chat links', async () => {
  const activated: string[] = []
  const baseDeps = (overrides: Partial<BootDeepLinkDeps<{ code: string }>> = {}): BootDeepLinkDeps<{ code: string }> => ({
    demo: false,
    parseMobileAuthCallbackUrl: url => (url.startsWith('dsbot://auth/callback') ? { code: 'abc' } : null),
    completeCloudSignIn: async () => ({ ok: true, pendingOffer: 'dsbot://pair?code=999' }),
    parseOpenChatUrl,
    listComputers: async () => ({ computers: [savedComputer] }),
    setActiveComputer: async id => { activated.push(id) },
    ...overrides,
  })

  assert.deepEqual(await resolveBootDeepLink(null, baseDeps()), { handled: false })
  assert.deepEqual(await resolveBootDeepLink('dsbot://pair?code=123', baseDeps()), {
    handled: true,
    kind: 'pair',
    offer: 'dsbot://pair?code=123',
  })

  assert.deepEqual(await resolveBootDeepLink('dsbot://auth/callback?code=abc', baseDeps()), {
    handled: true,
    kind: 'auth',
    pendingOffer: 'dsbot://pair?code=999',
  })

  assert.deepEqual(
    await resolveBootDeepLink('dsbot://auth/callback?code=abc', baseDeps({
      completeCloudSignIn: async () => { throw new Error('network') },
    })),
    { handled: true, kind: 'auth' },
  )

  const matchedChat = await resolveBootDeepLink('dsbot://open?kind=bot&id=b-1&host=host-1', baseDeps())
  assert.equal(matchedChat.handled, true)
  assert.equal(didBootDeepLinkSelectComputer(matchedChat), true)
  if (matchedChat.handled && matchedChat.kind === 'open-chat') {
    assert.equal(matchedChat.switchedHost, true)
    assert.deepEqual(matchedChat.computer, savedComputer)
    assert.deepEqual(matchedChat.target, { kind: 'bot', id: 'b-1', hostId: 'host-1' })
  }
  assert.deepEqual(activated, ['host-1'])

  // Missing host ignores bot/room deep links, but falls back to generic needs screen for needs links
  // without claiming to have selected a computer (so cold boot still calls loadComputer()).
  const missingBot = await resolveBootDeepLink('dsbot://open?kind=bot&id=b-1&host=missing-host', baseDeps())
  assert.deepEqual(missingBot, { handled: false })
  assert.equal(didBootDeepLinkSelectComputer(missingBot), false)

  const missingNeeds = await resolveBootDeepLink('dsbot://open?kind=needs&host=missing-host', baseDeps())
  assert.deepEqual(
    missingNeeds,
    { handled: true, kind: 'open-chat', target: { kind: 'needs' }, switchedHost: false },
  )
  assert.equal(didBootDeepLinkSelectComputer(missingNeeds), false)

  // Demo mode skips computer lookup.
  const demoChat = await resolveBootDeepLink('dsbot://open?kind=bot&id=b-1&host=any-host', baseDeps({ demo: true }))
  assert.deepEqual(demoChat, {
    handled: true,
    kind: 'open-chat',
    target: { kind: 'bot', id: 'b-1', hostId: 'any-host' },
    switchedHost: false,
  })
  assert.equal(didBootDeepLinkSelectComputer(demoChat), false)
})

test('isReleaseNotesShellReady and runReleaseNotesCheck gate release-notes display cleanly', async () => {
  const ready = {
    demo: false,
    hasIdentity: true,
    hadExistingIdentity: true,
    computer: savedComputer,
    adding: false,
    lang: 'en',
    seenReady: true,
  }
  assert.equal(isReleaseNotesShellReady(ready), true)
  assert.equal(isReleaseNotesShellReady({ ...ready, demo: true }), false)
  assert.equal(isReleaseNotesShellReady({ ...ready, adding: true }), false)
  assert.equal(isReleaseNotesShellReady({ ...ready, computer: null }), false)
  assert.equal(isReleaseNotesShellReady({ ...ready, seenReady: false }), false)
  assert.equal(isReleaseNotesShellReady({ ...ready, lang: undefined }), false)

  const opened: { mode: 'auto'; current: string | null }[] = []
  let settledCount = 0
  assert.equal(
    await runReleaseNotesCheck(
      { currentVersion: '1.2.0', hadExistingIdentity: true },
      {
        checkMobileReleaseNotes: async () => ({ show: true, current: '1.2.0' }),
        openMobileReleaseNotes: params => opened.push(params),
        isActive: () => true,
        onSettled: () => { settledCount += 1 },
      },
    ),
    true,
  )
  assert.deepEqual(opened, [{ mode: 'auto', current: '1.2.0' }])
  assert.equal(settledCount, 1)

  // Rejecting check still settles while active.
  assert.equal(
    await runReleaseNotesCheck(
      { currentVersion: '1.2.0', hadExistingIdentity: true },
      {
        checkMobileReleaseNotes: async () => { throw new Error('disk') },
        openMobileReleaseNotes: params => opened.push(params),
        isActive: () => true,
        onSettled: () => { settledCount += 1 },
      },
    ),
    false,
  )
  assert.equal(settledCount, 2)

  // Unmounted check does not open modal or settle.
  assert.equal(
    await runReleaseNotesCheck(
      { currentVersion: '1.2.0', hadExistingIdentity: true },
      {
        checkMobileReleaseNotes: async () => ({ show: true, current: '1.2.0' }),
        openMobileReleaseNotes: params => opened.push(params),
        isActive: () => false,
        onSettled: () => { settledCount += 1 },
      },
    ),
    false,
  )
  assert.equal(opened.length, 1)
  assert.equal(settledCount, 2)
})

test('shouldApplyAndroidBackgroundDelivery gates on Android and loaded computer or demo mode', () => {
  assert.equal(shouldApplyAndroidBackgroundDelivery('ios', false, savedComputer), false)
  assert.equal(shouldApplyAndroidBackgroundDelivery('android', false, undefined), false)
  assert.equal(shouldApplyAndroidBackgroundDelivery('android', false, null), true)
  assert.equal(shouldApplyAndroidBackgroundDelivery('android', false, savedComputer), true)
  assert.equal(shouldApplyAndroidBackgroundDelivery('android', true, undefined), true)
})
