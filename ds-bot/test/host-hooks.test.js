import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHostHooks, ensureHostHooks, install } from '../src/host/host-hooks.js'

test('host-hooks invokes sync and async listeners in deterministic registration order', async () => {
  const hooks = createHostHooks()
  const order = []

  const offA = hooks.on('storeSync', (tag) => { order.push(`a:${tag}`); return 'a' })
  hooks.on('storeSync', (tag) => { order.push(`b:${tag}`); return 'b' })

  assert.equal(hooks.has('storeSync'), true)
  assert.equal(hooks.has('unknown'), false)
  assert.deepEqual(hooks.emit('storeSync', 1), ['a', 'b'])
  assert.deepEqual(order, ['a:1', 'b:1'])

  offA()
  assert.deepEqual(hooks.emit('storeSync', 2), ['b'])
  assert.deepEqual(order, ['a:1', 'b:1', 'b:2'])

  const asyncOrder = []
  hooks.on('storeLoad', async (x) => {
    await new Promise(resolve => setTimeout(resolve, 10))
    asyncOrder.push(`first:${x}`)
    return 1
  })
  hooks.on('storeLoad', async (x) => {
    asyncOrder.push(`second:${x}`)
    return 2
  })
  assert.deepEqual(await hooks.emitAsync('storeLoad', 'ok'), [1, 2])
  assert.deepEqual(asyncOrder, ['first:ok', 'second:ok'])
})

test('host-hooks emitSome short-circuits while emitAny runs every subscriber', () => {
  const hooks = createHostHooks()
  const someHits = []
  hooks.on('approvalWaiting', () => { someHits.push('a'); return true })
  hooks.on('approvalWaiting', () => { someHits.push('b'); return true })
  assert.equal(hooks.emitSome('approvalWaiting'), true)
  assert.deepEqual(someHits, ['a'])

  const anyHits = []
  hooks.on('approvalsCancelled', () => { anyHits.push('a'); return true })
  hooks.on('approvalsCancelled', () => { anyHits.push('b'); return false })
  hooks.on('approvalsCancelled', () => { anyHits.push('c'); return true })
  assert.equal(hooks.emitAny('approvalsCancelled'), true)
  assert.deepEqual(anyHits, ['a', 'b', 'c'])
})

test('host-hooks validates inputs and ensureHostHooks is idempotent', () => {
  const rt = {}
  install(rt)
  const first = rt.hooks
  assert.equal(ensureHostHooks(rt), first)
  assert.throws(() => rt.hooks.on('', () => {}), TypeError)
  assert.throws(() => rt.hooks.on('x', 'not-a-fn'), TypeError)
})

test('host-hooks version advances monotonically on add/remove even when count is unchanged', () => {
  const hooks = createHostHooks()
  assert.equal(hooks.version('storeLoad'), 0)

  const fnA = () => {}
  const fnB = () => {}
  const offA = hooks.on('storeLoad', fnA)
  assert.equal(hooks.count('storeLoad'), 1)
  assert.equal(hooks.version('storeLoad'), 1)

  // Re-registering the same listener is a no-op and does not advance version.
  hooks.on('storeLoad', fnA)
  assert.equal(hooks.version('storeLoad'), 1)

  // Unsubscribing and re-registering a different listener keeps count === 1
  // while advancing version so caches invalidate reliably.
  offA()
  assert.equal(hooks.version('storeLoad'), 2)
  offA() // idempotent
  assert.equal(hooks.version('storeLoad'), 2)

  hooks.on('storeLoad', fnB)
  assert.equal(hooks.count('storeLoad'), 1)
  assert.equal(hooks.version('storeLoad'), 3)
})
