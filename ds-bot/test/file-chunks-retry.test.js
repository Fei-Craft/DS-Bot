import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileChunks } from '../src/shared/file-chunks.js'

const TARGET = { sessionId: 's1', seq: 7, index: 2 }
const TEXT = 'abcdefghij'
const STEP = 4
const SIZE = TEXT.length
const bytes = new TextEncoder().encode(TEXT)

function part(offset) {
  const slice = bytes.subarray(offset, Math.min(SIZE, offset + STEP))
  const nextOffset = offset + slice.length
  return {
    name: 'clip.mp4',
    mime: 'video/mp4',
    size: SIZE,
    version: 'v1',
    nextOffset,
    done: nextOffset === SIZE,
    bytes: Buffer.from(slice).toString('base64'),
  }
}

const transportFailure = () => Object.assign(new Error('network error'), { code: 'NETWORK', transport: true })

async function collect(options, call) {
  const parts = []
  for await (const chunk of fileChunks(call, TARGET, { retryDelayMs: 0, ...options })) parts.push(chunk)
  return parts
}

test('a chunk the link dropped is asked again and the file still arrives whole', async () => {
  let calls = 0
  let dropped = false
  const call = async (_endpoint, payload) => {
    calls += 1
    if (payload.offset === STEP && !dropped) {
      dropped = true
      throw transportFailure()
    }
    return part(payload.offset)
  }

  const parts = await collect({}, call)
  assert.equal(calls, 4, 'the dropped chunk is read once more')
  assert.deepEqual(parts.map(chunk => chunk.nextOffset), [4, 8, 10])
  assert.equal(Buffer.concat(parts.map(chunk => Buffer.from(chunk.data))).toString('utf8'), TEXT)
})

test('a file that keeps failing stops after the retry budget and reports the transport error', async () => {
  let calls = 0
  const call = async () => {
    calls += 1
    throw transportFailure()
  }

  await assert.rejects(collect({ retries: 2 }, call), /network error/)
  assert.equal(calls, 3, 'one try plus two retries')
})

test('a refusal is final and is not retried', async () => {
  let calls = 0
  const call = async () => {
    calls += 1
    throw Object.assign(new Error('This file is no longer available'), { code: 'bot/not-found' })
  }

  await assert.rejects(collect({}, call), /no longer available/)
  assert.equal(calls, 1)
})

test('an abort is final and is not retried', async () => {
  const controller = new AbortController()
  let calls = 0
  const call = async () => {
    calls += 1
    controller.abort()
    throw Object.assign(new Error('aborted'), { name: 'AbortError', transport: true })
  }

  await assert.rejects(collect({ signal: controller.signal }, call), /aborted/)
  assert.equal(calls, 1)
})

test('the binary path retries a dropped chunk too', async () => {
  let calls = 0
  let dropped = false
  const callBinary = async (_endpoint, payload) => {
    calls += 1
    if (payload.offset === 0 && !dropped) {
      dropped = true
      throw transportFailure()
    }
    const value = part(payload.offset)
    return { value, binary: bytes.subarray(payload.offset, value.nextOffset) }
  }

  const parts = await collect({ callBinary, pipeline: 1 }, async () => { throw new Error('unexpected text call') })
  assert.equal(calls, 4)
  assert.equal(Buffer.concat(parts.map(chunk => Buffer.from(chunk.data))).toString('utf8'), TEXT)
})
