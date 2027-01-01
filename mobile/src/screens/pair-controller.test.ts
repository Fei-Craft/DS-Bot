import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PairingOffer } from '../../../link/src/index.ts'
import type { PhoneIdentity, SavedComputer } from '../store.ts'
import { applyCloudAuthReload, executePairAttempt, resolvePendingSignInOffer } from './pair-controller.ts'

const identity: PhoneIdentity = {
  deviceId: 'phone-1',
  publicKey: 'b'.repeat(43),
  privateKey: 'c'.repeat(43),
  accessToken: 'd'.repeat(43),
}

const sampleOffer: PairingOffer = {
  server: 'wss://relay.example/v1/link',
  hostDeviceId: 'host-1',
  hostKey: 'a'.repeat(43),
  name: 'Mac Mini',
  code: '654321',
}

test('executePairAttempt pairs successfully, closes link, clears sign-in prompt, and saves computer', async () => {
  let closed = false
  let needsSignIn = true
  let error: string | null = 'stale'
  let lastOffer: string | null = null
  const paired: SavedComputer[] = []

  const outcome = await executePairAttempt('dsbot://pair?code=654321', {
    isWeb: false,
    identity,
    parseWebPairingInput: () => { throw new Error('unexpected web parser') },
    parsePhonePairingInput: () => sampleOffer,
    openLink: async (offer, id, code) => {
      assert.deepEqual(offer, sampleOffer)
      assert.deepEqual(id, identity)
      assert.equal(code, '654321')
      return { close: async () => { closed = true } }
    },
    addComputer: async offer => ({ server: offer.server, hostDeviceId: offer.hostDeviceId, hostKey: offer.hostKey, name: offer.name }),
    isAccountAuthError: () => false,
    fetchRelayAuthInfo: async () => ({}),
    errorText: failure => String(failure),
    getCurrentLink: () => '',
    setLink: () => {},
    setLastOffer: value => { lastOffer = value },
    setNeedsSignIn: value => { needsSignIn = value },
    setAuthIssuer: () => {},
    setError: value => { error = value },
    onPaired: computer => { paired.push(computer) },
  })

  assert.equal(outcome, 'paired')
  assert.equal(closed, true)
  assert.equal(needsSignIn, false)
  assert.equal(error, null)
  assert.equal(lastOffer, 'dsbot://pair?code=654321')
  assert.equal(paired.length, 1)
  assert.equal(paired[0].hostDeviceId, 'host-1')
})

test('executePairAttempt triggers cloud sign-in fallback on isAccountAuthError and updates authIssuer', async () => {
  let link = ''
  let lastOffer: string | null = null
  let needsSignIn = false
  let authIssuer = 'https://default.auth'
  let error: string | null = null

  const outcome = await executePairAttempt('dsbot://pair?code=654321', {
    isWeb: false,
    identity,
    parseWebPairingInput: () => sampleOffer,
    parsePhonePairingInput: () => sampleOffer,
    openLink: async () => { throw Object.assign(new Error('Account required'), { code: 'ACCOUNT_AUTH_REQUIRED' }) },
    addComputer: async () => { throw new Error('should not save') },
    isAccountAuthError: failure => (failure as { code?: string })?.code === 'ACCOUNT_AUTH_REQUIRED',
    fetchRelayAuthInfo: async server => {
      assert.equal(server, sampleOffer.server)
      return { authIssuer: 'https://relay.auth.example' }
    },
    errorText: failure => (failure as Error).message,
    getCurrentLink: () => link,
    setLink: value => { link = value },
    setLastOffer: value => { lastOffer = value },
    setNeedsSignIn: value => { needsSignIn = value },
    setAuthIssuer: value => { authIssuer = value },
    setError: value => { error = value },
    onPaired: () => { throw new Error('should not pair') },
  })

  // Flush microtask for fetchRelayAuthInfo.
  await Promise.resolve()

  assert.equal(outcome, 'needs-sign-in')
  assert.equal(needsSignIn, true)
  assert.equal(link, 'dsbot://pair?code=654321')
  assert.equal(lastOffer, 'dsbot://pair?code=654321')
  assert.equal(authIssuer, 'https://relay.auth.example')
  assert.equal(error, 'Account required')

  // Stale or rejected fetchRelayAuthInfo must not overwrite authIssuer or cause unhandled rejections.
  let stale = false
  let resolveSlowAuth!: (value: { authIssuer?: string }) => void
  authIssuer = 'https://current.auth'
  await executePairAttempt('dsbot://pair?code=654321', {
    isWeb: false,
    identity,
    parseWebPairingInput: () => sampleOffer,
    parsePhonePairingInput: () => sampleOffer,
    openLink: async () => { throw Object.assign(new Error('Account required'), { code: 'ACCOUNT_AUTH_REQUIRED' }) },
    addComputer: async () => { throw new Error('should not save') },
    isAccountAuthError: () => true,
    fetchRelayAuthInfo: () => new Promise(resolve => { resolveSlowAuth = resolve }),
    errorText: failure => (failure as Error).message,
    getCurrentLink: () => link,
    setLink: value => { link = value },
    setLastOffer: value => { lastOffer = value },
    setNeedsSignIn: value => { needsSignIn = value },
    setAuthIssuer: value => { authIssuer = value },
    isStale: () => stale,
    setError: value => { error = value },
    onPaired: () => { throw new Error('should not pair') },
  })
  stale = true
  resolveSlowAuth({ authIssuer: 'https://stale.auth.example' })
  await Promise.resolve()
  assert.equal(authIssuer, 'https://current.auth')

  await executePairAttempt('dsbot://pair?code=654321', {
    isWeb: false,
    identity,
    parseWebPairingInput: () => sampleOffer,
    parsePhonePairingInput: () => sampleOffer,
    openLink: async () => { throw Object.assign(new Error('Account required'), { code: 'ACCOUNT_AUTH_REQUIRED' }) },
    addComputer: async () => { throw new Error('should not save') },
    isAccountAuthError: () => true,
    fetchRelayAuthInfo: async () => { throw new Error('network offline') },
    errorText: failure => (failure as Error).message,
    getCurrentLink: () => link,
    setLink: value => { link = value },
    setLastOffer: value => { lastOffer = value },
    setNeedsSignIn: value => { needsSignIn = value },
    setAuthIssuer: value => { authIssuer = value },
    setError: value => { error = value },
    onPaired: () => { throw new Error('should not pair') },
  })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(authIssuer, 'https://current.auth')
})

test('executePairAttempt routes DSH Remote account auth failures to DSH sign-in state', async () => {
  const dshOffer: PairingOffer = {
    protocol: 'dsh-remote',
    server: 'https://dsh.r2049.cn',
    hostDeviceId: 'host-dsh',
    hostKey: 'e'.repeat(43),
    name: 'DSH Mac',
    code: '123456',
  }
  let needsSignIn = true
  let dshNeedsSignIn = false
  let dshServer = ''
  let link = ''
  let error: string | null = null
  let fetchedRelayAuthInfo = false

  const outcome = await executePairAttempt('dsbot://pair?dsh=1', {
    isWeb: false,
    identity,
    parseWebPairingInput: () => dshOffer,
    parsePhonePairingInput: () => dshOffer,
    isDshComputer: offer => offer.protocol === 'dsh-remote',
    openLink: async () => {
      throw Object.assign(new Error('Sign in with your DS Bot account'), {
        code: 'ACCOUNT_AUTH_REQUIRED',
        dshServer: 'https://dsh.r2049.cn',
      })
    },
    addComputer: async () => { throw new Error('should not save') },
    isAccountAuthError: failure => (failure as { code?: string })?.code === 'ACCOUNT_AUTH_REQUIRED',
    fetchRelayAuthInfo: async () => {
      fetchedRelayAuthInfo = true
      return { authIssuer: 'https://unexpected.auth' }
    },
    errorText: failure => (failure as Error).message,
    getCurrentLink: () => link,
    setLink: value => { link = value },
    setLastOffer: () => {},
    setNeedsSignIn: value => { needsSignIn = value },
    setDshServer: value => { dshServer = value },
    setDshNeedsSignIn: value => { dshNeedsSignIn = value },
    setAuthIssuer: () => {},
    setError: value => { error = value },
    onPaired: () => { throw new Error('should not pair') },
  })

  assert.equal(outcome, 'needs-sign-in')
  assert.equal(needsSignIn, false)
  assert.equal(dshNeedsSignIn, true)
  assert.equal(dshServer, 'https://dsh.r2049.cn')
  assert.equal(link, 'dsbot://pair?dsh=1')
  assert.equal(fetchedRelayAuthInfo, false)
  assert.equal(error, 'Sign in with your DS Bot account')
})

test('executePairAttempt reports non-auth errors without entering cloud sign-in fallback', async () => {
  let needsSignIn = false
  let error: string | null = null

  const outcome = await executePairAttempt('bad-input', {
    isWeb: true,
    identity,
    parseWebPairingInput: () => { throw new Error('Invalid pairing link') },
    parsePhonePairingInput: () => sampleOffer,
    openLink: async () => ({ close: async () => {} }),
    addComputer: async () => ({ server: '', hostDeviceId: '', hostKey: '', name: '' }),
    isAccountAuthError: () => false,
    fetchRelayAuthInfo: async () => ({}),
    errorText: failure => (failure as Error).message,
    getCurrentLink: () => '',
    setLink: () => {},
    setLastOffer: () => {},
    setNeedsSignIn: value => { needsSignIn = value },
    setAuthIssuer: () => {},
    setError: value => { error = value },
    onPaired: () => {},
  })

  assert.equal(outcome, 'error')
  assert.equal(needsSignIn, false)
  assert.equal(error, 'Invalid pairing link')
})

test('applyCloudAuthReload resumes pending pairing after sign-in and surfaces auth errors', () => {
  const firstRetried: string[] = []
  let needsSignIn = true
  let error: string | null = 'Account required'
  let authIssuer = ''
  let lastOffer: string | null = null

  applyCloudAuthReload(
    {
      nextSession: null,
      nextPending: {
        issuer: 'https://issuer.example',
        provider: 'github',
        authUrl: 'https://issuer.example/auth',
        createdAt: 1,
        expiresAt: 10_000,
        pendingOffer: 'dsbot://pair?from=pending',
      },
      authError: 'Sign-in canceled',
      needsSignIn: true,
      currentLink: '',
      lastOffer: null,
    },
    {
      translate: key => key,
      setCloudSession: () => {},
      setPendingSignIn: () => {},
      setAuthIssuer: value => { authIssuer = value },
      setLastOffer: value => { lastOffer = value },
      setNeedsSignIn: value => { needsSignIn = value },
      setError: value => { error = value },
      retryPair: uri => firstRetried.push(uri),
    },
  )

  assert.equal(authIssuer, 'https://issuer.example')
  assert.equal(lastOffer, 'dsbot://pair?from=pending')
  assert.equal(error, 'Sign-in canceled')
  assert.deepEqual(firstRetried, [])

  const secondRetried: string[] = []
  applyCloudAuthReload(
    {
      nextSession: {
        issuer: 'https://issuer.example',
        refreshToken: 'r',
        user: null,
        updatedAt: Date.now(),
      },
      nextPending: null,
      authError: null,
      needsSignIn,
      currentLink: '',
      lastOffer,
    },
    {
      translate: key => key,
      setCloudSession: () => {},
      setPendingSignIn: () => {},
      setAuthIssuer: () => {},
      setLastOffer: () => {},
      setNeedsSignIn: value => { needsSignIn = value },
      setError: value => { error = value },
      retryPair: uri => secondRetried.push(uri),
    },
  )

  assert.equal(needsSignIn, false)
  assert.equal(error, null)
  assert.deepEqual(secondRetried, ['dsbot://pair?from=pending'])

  assert.equal(resolvePendingSignInOffer('dsbot://pair?a=1', '  ', 'dsbot://pair?b=2'), 'dsbot://pair?a=1')
  assert.equal(resolvePendingSignInOffer(null, ' dsbot://pair?c=3 ', 'dsbot://pair?b=2'), 'dsbot://pair?c=3')
  assert.equal(resolvePendingSignInOffer(null, '   ', 'dsbot://pair?b=2'), 'dsbot://pair?b=2')
})
