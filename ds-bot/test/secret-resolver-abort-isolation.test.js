import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createProviderRegistry } from '../src/host/secret-providers/registry.js'
import { createSecretResolver } from '../src/host/secret-providers/resolver.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

test('evicts aborted batch from inflight immediately so concurrent caller gets real secret without overlap', async () => {
  let active = 0
  let maxConcurrent = 0
  const calls = []
  const secondStarted = Promise.withResolvers()
  const allowFirstExit = Promise.withResolvers()

  const driver = {
    kind: 'mock',
    label: 'Mock',
    isReference: ref => ref.startsWith('mock://'),
    validateConfig: () => ({}),
    readBatch: (_cfg, refs, signal) => {
      active += 1
      maxConcurrent = Math.max(maxConcurrent, active)
      const callIndex = calls.length
      const gate = Promise.withResolvers()
      const exited = Promise.withResolvers()
      calls.push({ callIndex, refs: [...refs], signal, gate, exited })
      if (callIndex === 1) secondStarted.resolve()

      return new Promise((resolve, reject) => {
        let settled = false
        const finish = (err, val) => {
          if (settled) return
          settled = true
          active -= 1
          exited.resolve()
          if (err) reject(err)
          else resolve(val)
        }
        const onAbort = () => {
          // Simulate op subprocess exiting asynchronously (~30ms after SIGTERM).
          Promise.all([delay(30), allowFirstExit.promise]).then(() => {
            finish(Object.assign(new Error('mock aborted'), { code: 'ABORT_ERR', name: 'AbortError' }))
          })
        }
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        gate.promise.then((val) => {
          signal?.removeEventListener('abort', onAbort)
          finish(null, val)
        }, (err) => {
          signal?.removeEventListener('abort', onAbort)
          finish(err)
        })
      })
    },
  }

  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]) })
  const item = { providerId: 'mock', config: { account: 'team' }, reference: 'mock://vault/service/alpha' }

  // Caller A starts batch 1 and enters readBatch.
  const acA = new AbortController()
  const pA = resolver.resolve([item], { signal: acA.signal })
  await tick()
  assert.equal(calls.length, 1)
  assert.equal(active, 1)

  // Caller A aborts -> batch 1 driver is still unwinding inside its async exit window.
  acA.abort()
  await assert.rejects(() => pA, err => err.code === 'ABORT_ERR')
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(active, 1, 'old readBatch must still be inside its async exit window')

  // Independent Caller B (and coalesced Caller C) request the same key during the exit window.
  const pB = resolver.resolve([item])
  const pC = resolver.resolve([item])
  await tick()
  assert.equal(calls.length, 1, 'batch 2 must wait for batch 1 to exit via groupLocks')

  // Allow batch 1 to finish its 30ms exit window; batch 2 must then start serially.
  allowFirstExit.resolve()
  await calls[0].exited.promise
  await Promise.race([
    secondStarted.promise,
    pB.then((res) => {
      const entry = res.get(item.reference)
      assert.fail(`Caller B was polluted by aborted batch: ok=${entry?.ok}, code=${entry?.error?.code}`)
    }),
  ])
  assert.equal(calls.length, 2, 'fresh caller must start a second readBatch instead of joining aborted batch')
  assert.equal(maxConcurrent, 1, 'groupLocks must serialize batch 2 after batch 1 exits (no overlapping prompts)')
  assert.equal(calls[1].signal.aborted, false)

  // Even after batch 1 finished its cleanup, Caller D must still coalesce into batch 2 (not evicted by batch 1).
  const pD = resolver.resolve([item])
  await tick()
  assert.equal(calls.length, 2, 'batch 1 cleanup must not evict batch 2 inflight entry')

  calls[1].gate.resolve(new Map([[item.reference, 'resolved-alpha-value']]))
  const [resB, resC, resD] = await Promise.all([pB, pC, pD])
  assert.deepEqual(resB.get(item.reference), { ok: true, value: 'resolved-alpha-value' })
  assert.deepEqual(resC.get(item.reference), { ok: true, value: 'resolved-alpha-value' })
  assert.deepEqual(resD.get(item.reference), { ok: true, value: 'resolved-alpha-value' })
  assert.deepEqual(resolver.getCached('mock', { account: 'team' }, item.reference), { ok: true, value: 'resolved-alpha-value' })
})

test('evicts queued aborted batch behind groupLocks so following caller resolves cleanly without overlap', async () => {
  let active = 0
  let maxConcurrent = 0
  const calls = []

  const driver = {
    kind: 'mock',
    label: 'Mock',
    isReference: ref => ref.startsWith('mock://'),
    validateConfig: () => ({}),
    readBatch: (_cfg, refs, signal) => {
      active += 1
      maxConcurrent = Math.max(maxConcurrent, active)
      const gate = Promise.withResolvers()
      calls.push({ refs: [...refs], signal, gate })
      return gate.promise.finally(() => {
        active -= 1
      })
    },
  }

  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]) })
  const item0 = { providerId: 'mock', config: {}, reference: 'mock://vault/item/blocker' }
  const item1 = { providerId: 'mock', config: {}, reference: 'mock://vault/item/queued' }

  // Batch 0 holds groupLocks for (mock, {}).
  const p0 = resolver.resolve([item0])
  await tick()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].refs, [item0.reference])

  // Caller A queues Batch 1 behind Batch 0, then aborts before Batch 0 finishes.
  const acA = new AbortController()
  const pA = resolver.resolve([item1], { signal: acA.signal })
  await tick()
  assert.equal(calls.length, 1, 'batch 1 must remain queued behind batch 0')

  acA.abort()
  await assert.rejects(() => pA, err => err.code === 'ABORT_ERR')

  // While Batch 0 is STILL running, Caller B and Caller C request item1.
  const pB = resolver.resolve([item1])
  const pC = resolver.resolve([item1])
  await tick()
  assert.equal(calls.length, 1, 'fresh batch 2 must also wait behind batch 0 via groupLocks')

  // Release Batch 0: queued Batch 1 short-circuits without calling readBatch and without
  // evicting Batch 2; Batch 2 runs serially next.
  calls[0].gate.resolve(new Map([[item0.reference, 'resolved-blocker-value']]))
  const res0 = await p0
  assert.deepEqual(res0.get(item0.reference), { ok: true, value: 'resolved-blocker-value' })

  await tick()
  assert.equal(calls.length, 2, 'aborted queued batch must not invoke readBatch; batch 2 must run once')
  assert.deepEqual(calls[1].refs, [item1.reference])
  assert.equal(maxConcurrent, 1)

  // Caller D arriving while Batch 2 is active must coalesce into Batch 2.
  const pD = resolver.resolve([item1])
  await tick()
  assert.equal(calls.length, 2, 'queued aborted batch cleanup must not remove fresh batch 2 from inflight')

  calls[1].gate.resolve(new Map([[item1.reference, 'resolved-queued-value']]))
  const [resB, resC, resD] = await Promise.all([pB, pC, pD])
  assert.deepEqual(resB.get(item1.reference), { ok: true, value: 'resolved-queued-value' })
  assert.deepEqual(resC.get(item1.reference), { ok: true, value: 'resolved-queued-value' })
  assert.deepEqual(resD.get(item1.reference), { ok: true, value: 'resolved-queued-value' })
  assert.deepEqual(resolver.getCached('mock', {}, item1.reference), { ok: true, value: 'resolved-queued-value' })
})

test('partial caller abort on a shared multi-key batch keeps batch and inflight entries intact', async () => {
  const calls = []
  const driver = {
    kind: 'mock',
    label: 'Mock',
    isReference: ref => ref.startsWith('mock://'),
    validateConfig: () => ({}),
    readBatch: (_cfg, refs, signal) => {
      const gate = Promise.withResolvers()
      calls.push({ refs: [...refs], signal, gate })
      return gate.promise
    },
  }

  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]) })
  const item1 = { providerId: 'mock', config: {}, reference: 'mock://vault/shared/k1' }
  const item2 = { providerId: 'mock', config: {}, reference: 'mock://vault/shared/k2' }

  // Caller A requests [K1, K2]; Caller B requests only [K2] and shares the same batch.
  const acA = new AbortController()
  const acB = new AbortController()
  const pA = resolver.resolve([item1, item2], { signal: acA.signal })
  const pB = resolver.resolve([item2], { signal: acB.signal })
  await tick()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].refs, [item1.reference, item2.reference])

  // Only Caller A aborts -> Caller B is still waiting (waiters.size > 0), so batch must NOT abort
  // and neither K1 nor K2 may be evicted from inflight.
  acA.abort()
  await assert.rejects(() => pA, err => err.code === 'ABORT_ERR')
  assert.equal(calls[0].signal.aborted, false, 'batch must stay alive while Caller B is waiting')

  // Caller C requesting K1 must still coalesce onto the live batch 1.
  const pC = resolver.resolve([item1])
  await tick()
  assert.equal(calls.length, 1, 'live batch inflight entries must not be evicted on partial abort')

  calls[0].gate.resolve(new Map([
    [item1.reference, 'resolved-shared-k1'],
    [item2.reference, 'resolved-shared-k2'],
  ]))
  const [resB, resC] = await Promise.all([pB, pC])
  assert.deepEqual(resB.get(item2.reference), { ok: true, value: 'resolved-shared-k2' })
  assert.deepEqual(resC.get(item1.reference), { ok: true, value: 'resolved-shared-k1' })
  assert.equal(calls.length, 1)
})

test('evicts all keys of a multi-key batch synchronously once the last waiter aborts', async () => {
  let active = 0
  let maxConcurrent = 0
  const calls = []
  const secondStarted = Promise.withResolvers()
  const allowFirstExit = Promise.withResolvers()

  const driver = {
    kind: 'mock',
    label: 'Mock',
    isReference: ref => ref.startsWith('mock://'),
    validateConfig: () => ({}),
    readBatch: (_cfg, refs, signal) => {
      active += 1
      maxConcurrent = Math.max(maxConcurrent, active)
      const callIndex = calls.length
      const gate = Promise.withResolvers()
      const exited = Promise.withResolvers()
      calls.push({ callIndex, refs: [...refs], signal, gate, exited })
      if (callIndex === 1) secondStarted.resolve()

      return new Promise((resolve, reject) => {
        let settled = false
        const finish = (err, val) => {
          if (settled) return
          settled = true
          active -= 1
          exited.resolve()
          if (err) reject(err)
          else resolve(val)
        }
        const onAbort = () => {
          Promise.all([delay(30), allowFirstExit.promise]).then(() => {
            finish(Object.assign(new Error('mock aborted'), { code: 'ABORT_ERR', name: 'AbortError' }))
          })
        }
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        gate.promise.then((val) => {
          signal?.removeEventListener('abort', onAbort)
          finish(null, val)
        }, (err) => {
          signal?.removeEventListener('abort', onAbort)
          finish(err)
        })
      })
    },
  }

  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]) })
  const item1 = { providerId: 'mock', config: {}, reference: 'mock://vault/multi/k1' }
  const item2 = { providerId: 'mock', config: {}, reference: 'mock://vault/multi/k2' }

  // Caller A asks for [K1, K2], Caller B joins on [K2].
  const acA = new AbortController()
  const acB = new AbortController()
  const pA = resolver.resolve([item1, item2], { signal: acA.signal })
  const pB = resolver.resolve([item2], { signal: acB.signal })
  await tick()
  assert.equal(calls.length, 1)

  // First waiter aborts -> still active.
  acA.abort()
  await assert.rejects(() => pA, err => err.code === 'ABORT_ERR')
  assert.equal(calls[0].signal.aborted, false)

  // Last waiter aborts -> batch aborts and BOTH K1 and K2 are evicted synchronously.
  acB.abort()
  await assert.rejects(() => pB, err => err.code === 'ABORT_ERR')
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(active, 1, 'old batch is still unwinding after abort')

  // During the exit window, fresh requests for K1 and K2 must NOT see the aborted batch.
  const pC = resolver.resolve([item1, item2])
  const pD = resolver.resolve([item1])
  const pE = resolver.resolve([item2])
  await tick()
  assert.equal(calls.length, 1, 'fresh multi-key batch must wait for old batch to exit')

  allowFirstExit.resolve()
  await calls[0].exited.promise
  await Promise.race([
    secondStarted.promise,
    pC.then((res) => {
      const e1 = res.get(item1.reference)
      const e2 = res.get(item2.reference)
      assert.fail(`Caller C was polluted by aborted multi-key batch: k1=${e1?.error?.code ?? e1?.ok}, k2=${e2?.error?.code ?? e2?.ok}`)
    }),
  ])
  assert.equal(calls.length, 2, 'fresh multi-key request must run a new batch after old batch unwinds')
  assert.deepEqual(calls[1].refs, [item1.reference, item2.reference])
  assert.equal(maxConcurrent, 1)
  assert.equal(calls[1].signal.aborted, false)

  calls[1].gate.resolve(new Map([
    [item1.reference, 'resolved-multi-k1'],
    [item2.reference, 'resolved-multi-k2'],
  ]))
  const [resC, resD, resE] = await Promise.all([pC, pD, pE])
  assert.deepEqual(resC.get(item1.reference), { ok: true, value: 'resolved-multi-k1' })
  assert.deepEqual(resC.get(item2.reference), { ok: true, value: 'resolved-multi-k2' })
  assert.deepEqual(resD.get(item1.reference), { ok: true, value: 'resolved-multi-k1' })
  assert.deepEqual(resE.get(item2.reference), { ok: true, value: 'resolved-multi-k2' })
  assert.deepEqual(resolver.getCached('mock', {}, item1.reference), { ok: true, value: 'resolved-multi-k1' })
  assert.deepEqual(resolver.getCached('mock', {}, item2.reference), { ok: true, value: 'resolved-multi-k2' })
})

test('does not cache failure when last caller cancels and driver rejects with DOMException AbortError', async () => {
  let active = 0
  let maxConcurrent = 0
  const calls = []
  const allowFirstExit = Promise.withResolvers()

  const driver = {
    kind: 'mock',
    label: 'Mock',
    isReference: ref => ref.startsWith('mock://'),
    validateConfig: () => ({}),
    readBatch: (_cfg, refs, signal) => {
      active += 1
      maxConcurrent = Math.max(maxConcurrent, active)
      const gate = Promise.withResolvers()
      const exited = Promise.withResolvers()
      calls.push({ refs: [...refs], signal, gate, exited })

      return new Promise((resolve, reject) => {
        let settled = false
        const finish = (err, val) => {
          if (settled) return
          settled = true
          active -= 1
          exited.resolve()
          if (err) reject(err)
          else resolve(val)
        }
        const onAbort = () => {
          allowFirstExit.promise.then(() => {
            finish(new DOMException('Canceled', 'AbortError'))
          })
        }
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        gate.promise.then((val) => {
          signal?.removeEventListener('abort', onAbort)
          finish(null, val)
        }, (err) => {
          signal?.removeEventListener('abort', onAbort)
          finish(err)
        })
      })
    },
  }

  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]) })
  const item = { providerId: 'mock', config: {}, reference: 'mock://vault/dom/abort' }

  const ac = new AbortController()
  const p1 = resolver.resolve([item], { signal: ac.signal })
  await tick()
  assert.equal(calls.length, 1)

  ac.abort()
  await assert.rejects(() => p1, err => err.code === 'ABORT_ERR')
  assert.equal(calls[0].signal.aborted, true)

  allowFirstExit.resolve()
  await calls[0].exited.promise
  await tick()

  assert.equal(resolver.getCached('mock', {}, item.reference), undefined, 'DOMException AbortError from abandoned batch must not be cached')

  const p2 = resolver.resolve([item])
  await tick()
  assert.equal(calls.length, 2, 'next caller after DOMException AbortError must start a fresh readBatch')
  assert.equal(maxConcurrent, 1)

  calls[1].gate.resolve(new Map([[item.reference, 'fresh-after-dom-abort']]))
  const res2 = await p2
  assert.deepEqual(res2.get(item.reference), { ok: true, value: 'fresh-after-dom-abort' })
  assert.deepEqual(resolver.getCached('mock', {}, item.reference), { ok: true, value: 'fresh-after-dom-abort' })
})

test('does not cache per-item failure returned by driver after batch was canceled', async () => {
  const calls = []
  const allowFirstExit = Promise.withResolvers()

  const driver = {
    kind: 'mock',
    label: 'Mock',
    isReference: ref => ref.startsWith('mock://'),
    validateConfig: () => ({}),
    readBatch: (_cfg, refs, signal) => {
      const gate = Promise.withResolvers()
      const exited = Promise.withResolvers()
      calls.push({ refs: [...refs], signal, gate, exited })
      return new Promise((resolve) => {
        const onAbort = () => {
          allowFirstExit.promise.then(() => {
            exited.resolve()
            resolve(new Map(refs.map(ref => [ref, { ok: false, error: new DOMException('Item canceled', 'AbortError') }])))
          })
        }
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        gate.promise.then((val) => {
          signal?.removeEventListener('abort', onAbort)
          exited.resolve()
          resolve(val)
        })
      })
    },
  }

  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]) })
  const item = { providerId: 'mock', config: {}, reference: 'mock://vault/item/abort' }

  const ac = new AbortController()
  const p1 = resolver.resolve([item], { signal: ac.signal })
  await tick()
  assert.equal(calls.length, 1)

  ac.abort()
  await assert.rejects(() => p1, err => err.code === 'ABORT_ERR')

  allowFirstExit.resolve()
  await calls[0].exited.promise
  await tick()

  assert.equal(resolver.getCached('mock', {}, item.reference), undefined, 'per-item failure from abandoned batch must not be cached')

  const p2 = resolver.resolve([item])
  await tick()
  assert.equal(calls.length, 2, 'subsequent request must invoke driver again')

  calls[1].gate.resolve(new Map([[item.reference, 'fresh-item-value']]))
  const res2 = await p2
  assert.deepEqual(res2.get(item.reference), { ok: true, value: 'fresh-item-value' })
})
