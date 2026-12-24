import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  IMAGE_DATA_PLACEHOLDER,
  MAX_HEADER_BYTES,
  MAX_SLOTS_BYTES,
  SLOT_BYTES,
  createFrameReader,
  encodeFrame,
  liftStringSlots,
  omitImageData,
  restoreStringSlots,
} from '../src/host/code-mode/protocol.js'
import { ScriptWorkerPool } from '../src/host/code-mode/sandbox-host.js'

function feedFrame(header, buffers = []) {
  const frames = []
  const errors = []
  const reader = createFrameReader({
    onFrame: frame => frames.push(frame),
    onError: err => errors.push(err),
  })
  for (const part of encodeFrame(header, buffers)) {
    reader.push(part)
  }
  return { frames, errors }
}

describe('code-mode IPC protocol hardening', () => {
  it('rejects __proto__, constructor, prototype, unknown, and missing slotTarget without polluting Object.prototype', () => {
    const marker = '__dsb_proto_slot_target_polluted__'
    delete Object.prototype[marker]

    try {
      const payload = Buffer.from('polluted', 'utf8')
      const badHeaders = [
        { type: 'text', slotTarget: '__proto__', slots: [{ path: [marker], bytes: payload.length }] },
        { type: 'text', slotTarget: 'constructor', slots: [{ path: ['prototype', marker], bytes: payload.length }] },
        { type: 'text', slotTarget: 'prototype', slots: [{ path: [marker], bytes: payload.length }] },
        { type: 'text', slotTarget: 'arbitraryField', arbitraryField: { x: null }, slots: [{ path: ['x'], bytes: payload.length }] },
        { type: 'text', slotTarget: 'value', slots: [{ path: [marker], bytes: payload.length }] },
        { type: 'text', slots: [{ path: [], bytes: payload.length }] },
      ]

      for (const header of badHeaders) {
        const { frames, errors } = feedFrame(header, [payload])
        assert.equal(frames.length, 0, `expected frame rejected for slotTarget=${String(header.slotTarget)}`)
        assert.equal(errors.length, 1)
        assert.equal(Object.hasOwn(Object.prototype, marker), false)
        assert.equal(({})[marker], undefined)
      }
    } finally {
      delete Object.prototype[marker]
    }
  })

  it('rejects array prototype traversal, non-index array writes, forbidden keys, and prototype containers', () => {
    const marker = '__dsb_proto_array_slot_polluted__'
    delete Object.prototype[marker]
    delete Array.prototype[marker]

    try {
      const payload = Buffer.from('evil', 'utf8')

      // Intermediate array traversal into Array.prototype -> Object.prototype
      const viaFrame = feedFrame(
        {
          type: 'text',
          slotTarget: 'value',
          value: [],
          slots: [{ path: ['__proto__', '__proto__', marker], bytes: payload.length }],
        },
        [payload],
      )
      assert.equal(viaFrame.frames.length, 0)
      assert.equal(viaFrame.errors.length, 1)
      assert.equal(Object.hasOwn(Object.prototype, marker), false)
      assert.equal(({})[marker], undefined)

      // Array leaf non-index and out-of-bounds writes
      for (const badLeaf of ['push', '__proto__', 'length', '0', -1, 1.5, 1, 99]) {
        const arr = [null]
        assert.throws(
          () => restoreStringSlots(arr, [{ path: [badLeaf], bytes: payload.length }], [payload]),
          TypeError,
          `expected TypeError for array leaf ${JSON.stringify(badLeaf)}`,
        )
        assert.equal(arr.push, Array.prototype.push)
        assert.equal(arr.length, 1)
      }

      // Direct prototype container refusal and forbidden object keys
      assert.throws(
        () => restoreStringSlots(Object.prototype, [{ path: [marker], bytes: payload.length }], [payload]),
        TypeError,
      )
      assert.throws(
        () => restoreStringSlots(Array.prototype, [{ path: [marker], bytes: payload.length }], [payload]),
        TypeError,
      )
      for (const forbidden of ['__proto__', 'constructor', 'prototype']) {
        const obj = JSON.parse(`{"${forbidden}":null}`)
        assert.throws(
          () => restoreStringSlots(obj, [{ path: [forbidden], bytes: payload.length }], [payload]),
          TypeError,
        )
      }
      assert.throws(
        () => restoreStringSlots({}, [{ path: ['missing'], bytes: payload.length }], [payload]),
        TypeError,
      )
      assert.equal(Object.hasOwn(Object.prototype, marker), false)
      assert.equal(Object.hasOwn(Array.prototype, marker), false)
    } finally {
      delete Object.prototype[marker]
      delete Array.prototype[marker]
    }
  })

  it('accepts all valid slotTarget fields and safely round-trips objects with own forbidden-named keys', () => {
    const big = 'X'.repeat(SLOT_BYTES + 17)
    const validTargets = ['payload', 'value', 'content', 'input', 'inputs', 'returnValue', 'message', 'storeOps']

    for (const target of validTargets) {
      const { skeleton, slots, buffers } = liftStringSlots({ items: ['ok', big] })
      const { frames, errors } = feedFrame(
        { type: 'test', slotTarget: target, [target]: skeleton, slots },
        buffers,
      )
      assert.equal(errors.length, 0, `unexpected error for valid slotTarget=${target}`)
      assert.equal(frames.length, 1)
      assert.deepEqual(frames[0][target], { items: ['ok', big] })
    }

    // Fallback target resolution when slotTarget is omitted
    const fallbackLifted = liftStringSlots(big)
    const fallbackRes = feedFrame({ type: 'text', value: fallbackLifted.skeleton, slots: fallbackLifted.slots }, fallbackLifted.buffers)
    assert.equal(fallbackRes.errors.length, 0)
    assert.equal(fallbackRes.frames[0].value, big)

    // Legitimate guest data containing own prototype/constructor/__proto__ keys stays inline and round-trips safely
    const tricky = JSON.parse(`{"__proto__":{"big":"${big}"},"constructor":"${big}","prototype":"${big}","normal":"${big}"}`)
    const liftedTricky = liftStringSlots(tricky)
    assert.equal(liftedTricky.slots.length, 1)
    assert.deepEqual(liftedTricky.slots[0].path, ['normal'])
    const roundTrip = feedFrame(
      { type: 'done', slotTarget: 'returnValue', returnValue: liftedTricky.skeleton, slots: liftedTricky.slots },
      liftedTricky.buffers,
    )
    assert.equal(roundTrip.errors.length, 0)
    assert.equal(roundTrip.frames[0].returnValue.normal, big)
    assert.equal(roundTrip.frames[0].returnValue.constructor, big)
    assert.equal(roundTrip.frames[0].returnValue.prototype, big)
    assert.equal(Object.hasOwn(roundTrip.frames[0].returnValue, '__proto__'), true)
    assert.equal(roundTrip.frames[0].returnValue['__proto__'].big, big)
  })

  it('omitImageData preserves own __proto__ keys without mutating returned prototypes', () => {
    const input = JSON.parse(
      '{"__proto__":{"leaked":true},"ok":1,"img":{"type":"image","source":{"__proto__":{"srcLeaked":true},"type":"base64","mediaType":"image/png","data":"YWJj"}}}',
    )
    const cleaned = omitImageData(input)
    assert.equal(Object.getPrototypeOf(cleaned), Object.prototype)
    assert.equal(Object.hasOwn(cleaned, '__proto__'), true)
    assert.deepEqual(cleaned['__proto__'], { leaked: true })
    assert.equal(cleaned.leaked, undefined)
    assert.equal(cleaned.ok, 1)
    assert.equal(Object.getPrototypeOf(cleaned.img.source), Object.prototype)
    assert.equal(Object.hasOwn(cleaned.img.source, '__proto__'), true)
    assert.equal(cleaned.img.source.srcLeaked, undefined)
    assert.equal(cleaned.img.source.data, IMAGE_DATA_PLACEHOLDER)
  })
})

describe('code-mode sandbox-host dispose and tool_result hardening', () => {
  it('dispose() immediately settles active run() and synchronously aborts in-flight onToolCall signal', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 2_000 })
    let toolSignalAborted = false
    let releaseStarted
    const toolStarted = new Promise(resolve => { releaseStarted = resolve })

    const run = pool.run({
      code: 'await tools.hang({})',
      bindings: [{ path: ['hang'], toolName: 'hang' }],
      onToolCall: ({ signal }) => {
        signal.addEventListener('abort', () => { toolSignalAborted = true }, { once: true })
        releaseStarted()
        return new Promise(() => {})
      },
    })

    await Promise.race([
      toolStarted,
      run.result.then(r => { throw new Error(`run settled before tool call started: ${JSON.stringify(r)}`) }),
    ])
    const startedAt = Date.now()
    pool.dispose()

    assert.equal(toolSignalAborted, true, 'dispose() must synchronously abort in-flight onToolCall signal')
    const outcome = await Promise.race([
      run.result,
      new Promise((_, reject) => setTimeout(() => reject(new Error('run.result hung after dispose()')), 500)),
    ])
    await run.started
    const elapsedMs = Date.now() - startedAt
    assert.ok(elapsedMs < 200, `expected immediate settlement on dispose(), got ${elapsedMs}ms`)
    assert.equal(outcome.status, 'failed')
    assert.match(outcome.error?.message ?? '', /disposed/i)
    assert.equal(pool.totalHeldBytes, 0)

    // Idempotent second dispose()
    pool.dispose()
  })

  it('dispose() right after signal abort settles immediately as cancelled without stalling for graceMs', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 2_000 })
    const controller = new AbortController()
    let releaseStarted
    const toolStarted = new Promise(resolve => { releaseStarted = resolve })

    const run = pool.run({
      code: 'await tools.hang({})',
      bindings: [{ path: ['hang'], toolName: 'hang' }],
      signal: controller.signal,
      onToolCall: () => {
        releaseStarted()
        return new Promise(() => {})
      },
    })

    await Promise.race([
      toolStarted,
      run.result.then(r => { throw new Error(`run settled before tool call started: ${JSON.stringify(r)}`) }),
    ])
    const startedAt = Date.now()
    controller.abort()
    pool.dispose()

    const outcome = await Promise.race([
      run.result,
      new Promise((_, reject) => setTimeout(() => reject(new Error('run.result stalled after abort+dispose')), 500)),
    ])
    const elapsedMs = Date.now() - startedAt
    assert.ok(elapsedMs < 200, `expected immediate cancellation on dispose(), got ${elapsedMs}ms`)
    assert.equal(outcome.status, 'cancelled')
    assert.equal(pool.totalHeldBytes, 0)
  })

  it('dispose() immediately settles active runDryRun() with reason disposed instead of waiting for hardTimer', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 2_000 })
    // Warm one worker so runDryRun enters active execution deterministically before dispose().
    const warm = await pool.runDryRun({ code: 'const x = 1', bindings: [], timeoutMs: 1_000 })
    assert.equal(warm.ok, true)

    const dryPromise = pool.runDryRun({
      code: 'while (true) {}',
      bindings: [],
      timeoutMs: 3_000,
    })
    // Wait one tick so the warm worker is moved into _active and dry_run frame is sent.
    await new Promise(resolve => setTimeout(resolve, 25))

    const startedAt = Date.now()
    pool.dispose()

    const res = await Promise.race([
      dryPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('runDryRun hung after dispose()')), 500)),
    ])
    const elapsedMs = Date.now() - startedAt
    assert.ok(elapsedMs < 200, `expected immediate dry-run disposal, got ${elapsedMs}ms`)
    assert.equal(res.ok, false)
    assert.equal(res.truncated, true)
    assert.equal(res.reason, 'disposed')
  })

  it('dispose() during worker spawn aborts pending spawns and settles run() and runDryRun() promptly', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 2_000 })
    const run = pool.run({ code: 'return 1' })
    const dryPromise = pool.runDryRun({ code: 'const x = 1', bindings: [], timeoutMs: 2_000 })

    const startedAt = Date.now()
    pool.dispose()

    const [runRes, dryRes] = await Promise.race([
      Promise.all([run.result, dryPromise]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('spawning tasks hung after dispose()')), 1_000)),
    ])
    await run.started
    const elapsedMs = Date.now() - startedAt
    assert.ok(elapsedMs < 500, `expected prompt settlement during spawn dispose, got ${elapsedMs}ms`)
    assert.equal(runRes.status, 'failed')
    assert.match(runRes.error?.message ?? '', /disposed/i)
    assert.equal(dryRes.ok, false)
    assert.equal(dryRes.reason, 'disposed')
    assert.equal(pool.totalHeldBytes, 0)
  })

  it('near-32MiB slotless tool_result (header > MAX_HEADER_BYTES) returns catchable tool error without hanging or leaking heldBytes', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      // Strings < SLOT_BYTES stay in header skeleton; raw JSON <= 32 MiB, header envelope pushes > MAX_HEADER_BYTES.
      const chunk = 'a'.repeat(10_000)
      const arr = Array.from({ length: 3354 }, () => chunk)
      const remaining = MAX_HEADER_BYTES - Buffer.byteLength(JSON.stringify(arr), 'utf8') - 20
      arr.push('b'.repeat(remaining))
      const rawBytes = Buffer.byteLength(JSON.stringify(arr), 'utf8')
      assert.ok(rawBytes <= MAX_HEADER_BYTES && rawBytes > MAX_HEADER_BYTES - 50)

      const run = pool.run({
        code: `
          try {
            await tools.big({})
            return { caught: false }
          } catch (err) {
            return { caught: true, message: err.message }
          }
        `,
        bindings: [{ path: ['big'], toolName: 'big' }],
        onToolCall: async () => ({ value: arr, isError: false, isExecuteResult: false }),
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on oversized tool_result header')), 5_000)),
      ])
      assert.equal(outcome.status, 'completed')
      assert.equal(outcome.returnValue?.caught, true)
      assert.match(outcome.returnValue?.message ?? '', /IPC header limit/i)
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })

  it('oversized slot payload (> MAX_SLOTS_BYTES) returns catchable tool error without crashing worker or leaking heldBytes', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      const oversizedSlot = 'z'.repeat(MAX_SLOTS_BYTES + 1024)
      const run = pool.run({
        code: `
          try {
            await tools.huge({})
            return { caught: false }
          } catch (err) {
            return { caught: true, message: err.message }
          }
        `,
        bindings: [{ path: ['huge'], toolName: 'huge' }],
        onToolCall: async () => ({ value: oversizedSlot, isError: false, isExecuteResult: false }),
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on oversized slot payload')), 5_000)),
      ])
      assert.equal(outcome.status, 'completed')
      assert.equal(outcome.returnValue?.caught, true)
      assert.match(outcome.returnValue?.message ?? '', /IPC slot limit/i)
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })

  it('fails closed instead of hanging when writing tool_result to worker stdin fails', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      const run = pool.run({
        code: 'return await tools.echo({})',
        bindings: [{ path: ['echo'], toolName: 'echo' }],
        onToolCall: async () => {
          // Simulate broken stdin write while worker process itself remains alive (no exit event).
          for (const activeWorker of pool._active) {
            activeWorker.child.stdin.write = () => {
              throw new Error('EPIPE simulated')
            }
          }
          return { value: { ok: true }, isError: false, isExecuteResult: false }
        },
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung after tool_result write failure')), 2_000)),
      ])
      assert.equal(outcome.status, 'failed')
      assert.match(outcome.error?.message ?? '', /Failed to write tool_result frame/i)
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })

  it('multi-part sendParts() failure fails closed without appending a fallback frame', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      let partCount = 0
      let fallbackWrites = 0
      let activeWorker
      const run = pool.run({
        code: 'return await tools.multi({})',
        bindings: [{ path: ['multi'], toolName: 'multi' }],
        onToolCall: async () => {
          activeWorker = [...pool._active][0]
          assert.ok(activeWorker, 'worker should be active during the tool call')
          const send = activeWorker.send.bind(activeWorker)
          activeWorker.send = (...args) => {
            fallbackWrites += 1
            return send(...args)
          }
          activeWorker.sendParts = (parts) => {
            partCount = parts.length
            return false
          }
          return {
            value: { payload: 'm'.repeat(SLOT_BYTES + 64) },
            isError: false,
            isExecuteResult: false,
          }
        },
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung after partial sendParts failure')), 2_000)),
      ])
      assert.ok(partCount > 2, 'regression must exercise a multi-part tool_result frame')
      assert.equal(fallbackWrites, 0, 'must not write a compact tool error frame after sendParts failed')
      assert.equal(activeWorker.alive, false, 'a broken multi-part write must kill the worker')
      assert.equal(outcome.status, 'failed')
      assert.equal(outcome.error?.origin, 'runtime')
      assert.match(outcome.error?.message ?? '', /Failed to write tool_result frame/i)
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })

  it('RangeError while measuring lifted tool_result returns a compact tool error without an unhandled rejection', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    const originalStringify = JSON.stringify
    const unhandled = []
    const onUnhandled = reason => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const run = pool.run({
        code: `
          try {
            await tools.unmeasurable({})
            return { caught: false }
          } catch (err) {
            return { caught: true, message: err.message }
          }
        `,
        bindings: [{ path: ['unmeasurable'], toolName: 'unmeasurable' }],
        onToolCall: async () => {
          // liftStringSlots walks values by hand; only JSON.stringify in
          // measureLiftedBytes sees this skeleton marker.
          JSON.stringify = function (value, ...args) {
            if (value !== null && typeof value === 'object' && value.__measure_failure__ === true) {
              throw new RangeError('Invalid string length')
            }
            return originalStringify.call(JSON, value, ...args)
          }
          return { value: { __measure_failure__: true }, isError: false, isExecuteResult: false }
        },
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung after measureLiftedBytes failure')), 2_000)),
      ])
      assert.equal(outcome.status, 'completed')
      assert.equal(outcome.returnValue?.caught, true)
      assert.match(outcome.returnValue?.message ?? '', /not serializable.*Invalid string length/i)
      assert.equal(pool.totalHeldBytes, 0)
      assert.deepEqual(unhandled, [])
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(unhandled, [])
    } finally {
      JSON.stringify = originalStringify
      process.off('unhandledRejection', onUnhandled)
      pool.dispose()
    }
  })
})
