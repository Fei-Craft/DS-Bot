// Unit tests for the shared SSE stream lifecycle and backpressure pacer
// (ds-bot/src/host/api/sse-stream.js). Complements the end-to-end HTTP
// integration suites (external-api-stream-auth, external-api-sse-limit) by
// exercising state transitions, two-phase cleanup/teardown, backpressure,
// replay drain, 32-bit clamped expiry, and late-error absorption directly.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { createSseLeaseManager } from '../src/host/api/sse-leases.js'
import {
  createSsePacer,
  createSseStreamLifecycle,
  noopErrorListener,
} from '../src/host/api/sse-stream.js'

function createFakeSocket() {
  const socket = new EventEmitter()
  socket.destroyed = false
  socket.destroy = () => {
    if (socket.destroyed) return
    socket.destroyed = true
    socket.emit('close')
  }
  return socket
}

function createFakeRes({ socket = createFakeSocket(), writeResult = true, writeThrows = false } = {}) {
  const res = new EventEmitter()
  res.socket = socket
  res.writableEnded = false
  res.writableFinished = false
  res.destroyed = false
  res.closed = false
  res.writableLength = 0
  res.chunks = []
  res.writeResult = writeResult
  res.write = (chunk) => {
    if (writeThrows) throw new Error('EPIPE')
    res.chunks.push(chunk)
    return typeof res.writeResult === 'function' ? res.writeResult(chunk) : res.writeResult
  }
  res.end = () => {
    res.writableEnded = true
  }
  res.destroy = () => {
    if (res.destroyed) return
    res.destroyed = true
    res.closed = true
  }
  return res
}

function createFakeAuth() {
  const listeners = new Set()
  return {
    listenerCount: () => listeners.size,
    onTokenChange: (fn) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    emitChange: () => {
      for (const fn of Array.from(listeners)) fn()
    },
  }
}

test('createSsePacer writes directly when not replaying and enforces backpressure limit', () => {
  const res = createFakeRes()
  let cleaned = 0
  let destroyed = 0
  let afterWrites = 0

  const pacer = createSsePacer(res, {
    isDead: () => res.destroyed || res.writableEnded,
    onCleanup: () => { cleaned += 1 },
    onDestroy: () => { destroyed += 1 },
  })

  assert.equal(pacer.enqueue('data: ok\n\n', { afterWrite: () => { afterWrites += 1 } }), true)
  assert.deepEqual(res.chunks, ['data: ok\n\n'])
  assert.equal(afterWrites, 1)
  assert.equal(cleaned, 0)

  // Exceeding 2 MiB writableLength tears down response + socket and evicts lease.
  res.writableLength = 2 * 1024 * 1024 + 1
  assert.equal(pacer.enqueue('data: stall\n\n'), false)
  assert.equal(cleaned, 1)
  assert.equal(destroyed, 1)
  assert.equal(res.destroyed, true)
  assert.equal(res.socket.destroyed, true)
})

test('createSsePacer paces replay across drain events and orders live frames behind replay', () => {
  const res = createFakeRes()
  let writeCount = 0
  res.writeResult = () => {
    writeCount += 1
    // First write requests backpressure; subsequent writes succeed immediately.
    return writeCount !== 1
  }

  const pacer = createSsePacer(res, {
    isDead: () => res.destroyed || res.writableEnded,
    onCleanup: () => {},
  })

  pacer.beginReplay()
  assert.equal(pacer.isReplaying(), true)
  assert.equal(pacer.enqueue('id: 1\ndata: r1\n\n'), true)
  assert.equal(pacer.enqueue('id: 2\ndata: r2\n\n'), true)
  assert.equal(pacer.enqueue('id: 3\ndata: skipped\n\n', { canSend: () => false }), false)
  // Nothing written until endReplay() starts pumping.
  assert.deepEqual(res.chunks, [])

  pacer.endReplay()
  // Paused after first frame because write returned false.
  assert.deepEqual(res.chunks, ['id: 1\ndata: r1\n\n'])
  assert.equal(pacer.isReplaying(), true)

  // Live event arriving mid-replay queues behind remaining replay frames.
  assert.equal(pacer.enqueue('id: 4\ndata: live\n\n'), true)
  assert.deepEqual(res.chunks, ['id: 1\ndata: r1\n\n'])

  // Emitting drain resumes and flushes remaining replay + queued live frames in order.
  res.emit('drain')
  assert.deepEqual(res.chunks, [
    'id: 1\ndata: r1\n\n',
    'id: 2\ndata: r2\n\n',
    'id: 4\ndata: live\n\n',
  ])
  assert.equal(pacer.isReplaying(), false)
})

test('createSsePacer aborts replay and invokes onUnauthorized when principal is revoked mid-drain', () => {
  const res = createFakeRes({ writeResult: false })
  let current = true
  let unauthorized = 0

  const pacer = createSsePacer(res, {
    isDead: () => res.destroyed || res.writableEnded,
    onCleanup: () => {},
    isCurrent: () => current,
    onUnauthorized: () => { unauthorized += 1 },
  })

  pacer.beginReplay()
  pacer.enqueue('data: first\n\n')
  pacer.enqueue('data: second\n\n')
  pacer.endReplay()
  assert.deepEqual(res.chunks, ['data: first\n\n'])

  current = false
  res.emit('drain')
  assert.equal(unauthorized, 1)
  assert.deepEqual(res.chunks, ['data: first\n\n'])
  assert.equal(pacer.isReplaying(), false)
})

test('createSsePacer tears down when live bytes queued during replay exceed backpressure limit', () => {
  const res = createFakeRes({ writeResult: false })
  let cleaned = 0
  let destroyed = 0

  const pacer = createSsePacer(res, {
    isDead: () => res.destroyed || res.writableEnded,
    onCleanup: () => { cleaned += 1 },
    onDestroy: () => { destroyed += 1 },
  })

  pacer.beginReplay()
  pacer.enqueue('data: replay\n\n')
  pacer.endReplay()
  assert.equal(pacer.isReplaying(), true)

  const hugeLiveFrame = `data: ${'x'.repeat(2 * 1024 * 1024 + 16)}\n\n`
  assert.equal(pacer.enqueue(hugeLiveFrame), false)
  assert.equal(cleaned, 1)
  assert.equal(destroyed, 1)
  assert.equal(res.destroyed, true)
  assert.equal(pacer.isReplaying(), false)
})

test('createSseStreamLifecycle preserves two-phase cleanup vs teardown and absorbs late errors', () => {
  const sseLeases = createSseLeaseManager({ maxSseConnections: 4 })
  const { lease } = sseLeases.acquire()
  const res = createFakeRes()
  const req = new EventEmitter()
  req.socket = res.socket
  lease.bind(res, req)

  const sseClients = new Set()
  const auth = createFakeAuth()
  const stateListeners = new Set()
  const onStateChange = (fn) => {
    stateListeners.add(fn)
    return () => { stateListeners.delete(fn) }
  }
  let onCleanupCalls = 0
  let allowed = true

  const stream = createSseStreamLifecycle({
    res,
    req,
    lease,
    sseLeases,
    sseClients,
    auth,
    principal: { isCurrent: () => allowed },
    authorized: () => allowed,
    shutdownFrame: 'data: [DONE]\n\n',
    onStateChange,
    onCleanup: () => { onCleanupCalls += 1 },
  })

  assert.equal(sseClients.has(stream.client), true)
  assert.equal(auth.listenerCount(), 1)
  assert.equal(stateListeners.size, 1)

  // Phase 1: cleanup() stops production and drops client from sseClients,
  // while keeping token/state revocation listeners alive until flush finishes.
  stream.ender.end()
  stream.cleanup()
  assert.equal(stream.isCleaned(), true)
  assert.equal(sseClients.size, 0)
  assert.equal(onCleanupCalls, 1)
  assert.equal(auth.listenerCount(), 1)
  assert.equal(stateListeners.size, 1)

  // Revocation while response is ended-but-unflushed still reaches client.close()
  // and destroys the response/socket so committed frames cannot flush.
  allowed = false
  auth.emitChange()
  assert.equal(res.destroyed, true)
  assert.equal(res.socket.destroyed, true)
  // No shutdown frame written because res.writableEnded was already true.
  assert.deepEqual(res.chunks, [])

  // Phase 2: teardown detached listeners and installed noopErrorListener.
  assert.equal(auth.listenerCount(), 0)
  assert.equal(stateListeners.size, 0)
  assert.ok(res.listeners('error').includes(noopErrorListener))
  // Late EPIPE/ECONNRESET on torn-down response does not throw.
  assert.doesNotThrow(() => {
    res.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }))
  })
})

test('createSseStreamLifecycle writes shutdownFrame on live revocation and detaches on finish', () => {
  const sseLeases = createSseLeaseManager({ maxSseConnections: 4 })
  const { lease } = sseLeases.acquire()
  const res = createFakeRes()
  const req = new EventEmitter()
  req.socket = res.socket
  lease.bind(res, req)

  const sseClients = new Set()
  const auth = createFakeAuth()
  let allowed = true

  const stream = createSseStreamLifecycle({
    res,
    req,
    lease,
    sseLeases,
    sseClients,
    auth,
    authorized: () => allowed,
    shutdownFrame: 'event: shutdown\ndata: {"reason":"server_shutdown"}\n\n',
  })

  allowed = false
  auth.emitChange()
  assert.deepEqual(res.chunks, ['event: shutdown\ndata: {"reason":"server_shutdown"}\n\n'])
  assert.equal(res.writableEnded, true)
  assert.equal(stream.isCleaned(), true)

  res.writableFinished = true
  res.emit('finish')
  assert.equal(auth.listenerCount(), 0)
  assert.equal(sseLeases.activeCount(), 0)
})

test('createSseStreamLifecycle closes immediately when unauthorized or already expired at open', () => {
  const sseLeases = createSseLeaseManager({ maxSseConnections: 4 })
  const { lease } = sseLeases.acquire()
  const res = createFakeRes()
  const sseClients = new Set()
  const auth = createFakeAuth()
  let cleanupCalls = 0

  const stream = createSseStreamLifecycle({
    res,
    lease,
    sseLeases,
    sseClients,
    auth,
    principal: { isCurrent: () => false, expiresAt: Date.now() - 1_000 },
    shutdownFrame: 'data: [DONE]\n\n',
    onCleanup: () => { cleanupCalls += 1 },
  })

  assert.equal(stream.isCleaned(), true)
  assert.equal(cleanupCalls, 1)
  assert.equal(sseClients.size, 0)
  assert.equal(res.writableEnded, true)
  assert.equal(res.listeners('error').includes(stream.cleanup), false)
  res.writableFinished = true
  res.emit('finish')
})

test('createSseStreamLifecycle schedules expiry timer (including 32-bit clamp) and fires on expiry', async () => {
  const sseLeases = createSseLeaseManager({ maxSseConnections: 4 })
  const { lease: shortLease } = sseLeases.acquire()
  const shortRes = createFakeRes()
  const sseClients = new Set()
  let expired = false

  const shortStream = createSseStreamLifecycle({
    res: shortRes,
    lease: shortLease,
    sseLeases,
    sseClients,
    principal: { expiresAt: Date.now() + 25, isCurrent: () => !expired },
    authorized: () => !expired,
    shutdownFrame: 'data: [DONE]\n\n',
  })

  assert.equal(shortStream.isCleaned(), false)
  await new Promise((resolve) => {
    setTimeout(() => {
      expired = true
      resolve()
    }, 10)
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(shortStream.isCleaned(), true)
  assert.deepEqual(shortRes.chunks, ['data: [DONE]\n\n'])
  shortRes.writableFinished = true
  shortRes.emit('finish')

  // A far-future expiresAt (> 2^31 - 1 ms) must clamp without triggering immediately.
  const { lease: farLease } = sseLeases.acquire()
  const farRes = createFakeRes()
  const farStream = createSseStreamLifecycle({
    res: farRes,
    lease: farLease,
    sseLeases,
    sseClients,
    principal: { expiresAt: Date.now() + 3_000_000_000, isCurrent: () => true },
    authorized: () => true,
  })
  assert.equal(farStream.isCleaned(), false)
  farLease.release()
  assert.equal(farStream.isCleaned(), true)
})

test('createSseStreamLifecycle removes client from sseClients before onCleanup runs', () => {
  const sseLeases = createSseLeaseManager({ maxSseConnections: 4 })
  const { lease } = sseLeases.acquire()
  const res = createFakeRes()
  const sseClients = new Set()

  const stream = createSseStreamLifecycle({
    res,
    lease,
    sseLeases,
    sseClients,
    authorized: () => true,
    onCleanup: () => {
      assert.equal(sseClients.size, 0, 'client must be removed before onCleanup runs')
      throw new Error('boom')
    },
  })

  assert.throws(() => stream.cleanup(), /boom/)
  assert.equal(sseClients.size, 0)
  lease.release()
})
