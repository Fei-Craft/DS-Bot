import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveConnectFallback } from './connect-fallback.ts'

test('resolveConnectFallback hides spinner, uses danger tone, and offers Pair again on pairingRejected', () => {
  const state = resolveConnectFallback({
    error: 'The computer did not accept this phone. Show a new QR code on the computer and scan it again.',
    authError: null,
    pairingRejected: true,
  })
  assert.equal(state.loading, false)
  assert.equal(state.tone, 'danger')
  assert.equal(state.primaryAction, 'pair')
  assert.ok(state.message.includes('Show a new QR code'))
})

test('resolveConnectFallback falls back to default localized rejection copy when error is null', () => {
  const state = resolveConnectFallback(
    { error: null, authError: null, pairingRejected: true },
    key => `[i18n] ${key}`,
  )
  assert.equal(state.loading, false)
  assert.equal(state.tone, 'danger')
  assert.equal(state.primaryAction, 'pair')
  assert.ok(state.message.startsWith('[i18n] '))
})

test('resolveConnectFallback hides spinner and offers Sign in on authError', () => {
  const state = resolveConnectFallback({
    error: 'Your DS Bot session expired. Sign in again.',
    authError: 'ACCOUNT_AUTH_EXPIRED',
    pairingRejected: false,
  })
  assert.equal(state.loading, false)
  assert.equal(state.tone, 'danger')
  assert.equal(state.primaryAction, 'signin')
})

test('resolveConnectFallback uses auth-expired default copy when authError is set and error is null', () => {
  const state = resolveConnectFallback(
    { error: null, authError: 'ACCOUNT_AUTH_EXPIRED', pairingRejected: false },
    key => `[i18n] ${key}`,
  )
  assert.equal(state.loading, false)
  assert.equal(state.tone, 'danger')
  assert.equal(state.primaryAction, 'signin')
  assert.equal(state.message, '[i18n] Your DS Bot session expired. Sign in again.')
})

test('resolveConnectFallback hides spinner, uses danger tone, and offers Pair again on configBlocked', () => {
  const state = resolveConnectFallback({
    error: 'Use wss:// for the Server. On Android, ws:// is only for private, IPv4 link-local, or loopback addresses on trusted networks.',
    authError: null,
    pairingRejected: false,
    configBlocked: true,
  })
  assert.equal(state.loading, false)
  assert.equal(state.tone, 'danger')
  assert.equal(state.primaryAction, 'pair')
  assert.ok(state.message.includes('wss://'))
})

test('resolveConnectFallback falls back to default localized config copy when configBlocked is true and error is null', () => {
  const state = resolveConnectFallback(
    { error: null, authError: null, pairingRejected: false, configBlocked: true },
    key => `[i18n] ${key}`,
  )
  assert.equal(state.loading, false)
  assert.equal(state.tone, 'danger')
  assert.equal(state.primaryAction, 'pair')
  assert.ok(state.message.startsWith('[i18n] Use wss://'))
})

test('resolveConnectFallback shows spinner and muted copy during normal connect', () => {
  const state = resolveConnectFallback({
    error: null,
    authError: null,
    pairingRejected: false,
    configBlocked: false,
  })
  assert.equal(state.loading, true)
  assert.equal(state.tone, 'muted')
  assert.equal(state.primaryAction, null)
  assert.equal(state.message, 'Connecting…')
})

test('ShellB and App wire RecoveryState for terminal pairing rejection, configBlocked, and boot failures', () => {
  const shellSource = readFileSync(fileURLToPath(new URL('./ShellB.tsx', import.meta.url)), 'utf8')
  assert.ok(shellSource.includes('resolveConnectFallback'), 'ShellB must use resolveConnectFallback')
  assert.ok(shellSource.includes('configBlocked'), 'ShellB must pass configBlocked to resolveConnectFallback')
  assert.ok(shellSource.includes('<RecoveryState'), 'ShellB must render shared RecoveryState')
  assert.ok(shellSource.includes("t('Pair again')"), 'ShellB must offer Pair again button')
  assert.ok(shellSource.includes('computers.add()'), 'Pair again must open pairing via ComputersCtx.add()')

  const appSource = readFileSync(fileURLToPath(new URL('../../App.tsx', import.meta.url)), 'utf8')
  assert.ok(appSource.includes('<RecoveryState'), 'Boot must render shared RecoveryState on bootError')
  assert.ok(appSource.includes('onAction={retryBoot}'), 'Boot must wire Retry to retryBoot')
})
