import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  createWinProcessTimeProbe as lockCreateWinProcessTimeProbe,
  pidAlive as lockPidAlive,
  processStartDefault as lockProcessStartDefault,
  procStatStart as lockProcStatStart,
  psLstart as lockPsLstart,
  WIN_NATIVE_UNAVAILABLE as LOCK_WIN_NATIVE_UNAVAILABLE,
} from '../src/host/home-lock.js'
import {
  createWinProcessTimeProbe,
  pidAlive,
  processStartDefault,
  procStatStart,
  psLstart,
  WIN_NATIVE_UNAVAILABLE,
} from '../src/host/process-start.js'
import {
  CLOSING_LINE,
  classifyJsValue,
  collectAllowedTypes,
  effectiveObjectSchema,
  formatExpectedTypes,
  normalizeToolSchemas,
  resolveRef,
  resolveSchemaNode,
} from '../src/host/code-mode/schema-utils.js'
import { preflightScript } from '../src/host/code-mode/preflight.js'
import { dryRunScript } from '../src/host/code-mode/dry-run.js'
import { matchUnloadedPack, normalizeTopLevelTools } from '../src/host/code-mode/sdk-gen.js'
import { readBoundedText } from '../src/host/http-bounded-text.js'
import { parseRetryAfter } from '../src/host/im/platforms/retry.js'

describe('process-start consolidation', () => {
  test('home-lock re-exports the exact process-start helpers and symbol', () => {
    assert.equal(lockPidAlive, pidAlive)
    assert.equal(lockProcStatStart, procStatStart)
    assert.equal(lockPsLstart, psLstart)
    assert.equal(lockCreateWinProcessTimeProbe, createWinProcessTimeProbe)
    assert.equal(lockProcessStartDefault, processStartDefault)
    assert.equal(LOCK_WIN_NATIVE_UNAVAILABLE, WIN_NATIVE_UNAVAILABLE)
  })

  test('processStartDefault handles win32 native probe and PowerShell fallback deterministically', () => {
    assert.equal(processStartDefault('win32', 0), undefined)
    assert.equal(processStartDefault('win32', -1), undefined)

    // Native probe returns FILETIME ticks -> prefixed with win:.
    assert.equal(
      processStartDefault('win32', 1234, { winNative: () => '133500000000000000' }),
      'win:133500000000000000',
    )
    // Native probe returns null (confirmed exited / access denied) -> null without falling back.
    assert.equal(
      processStartDefault('win32', 1234, {
        winNative: () => null,
        execFile: () => { throw new Error('should not fall back when native probe returns null') },
      }),
      null,
    )
    // Native probe unavailable -> falls back to execFile seam.
    assert.equal(
      processStartDefault('win32', 1234, {
        winNative: () => WIN_NATIVE_UNAVAILABLE,
        execFile: () => '133500000000000001\r\n',
      }),
      'win:133500000000000001',
    )
    assert.equal(
      processStartDefault('win32', 1234, {
        winNative: () => WIN_NATIVE_UNAVAILABLE,
        execFile: () => 'EXITED\r\n',
      }),
      null,
    )
    assert.equal(
      processStartDefault('win32', 1234, {
        winNative: () => WIN_NATIVE_UNAVAILABLE,
        execFile: () => 'DENIED\r\n',
      }),
      null,
    )
    // Non-numeric output fails closed (undefined).
    assert.equal(
      processStartDefault('win32', 1234, {
        winNative: () => WIN_NATIVE_UNAVAILABLE,
        execFile: () => 'unexpected-output\r\n',
      }),
      undefined,
    )
    // Timeout (ETIMEDOUT) fails closed without retrying a second shell candidate.
    let timeoutCalls = 0
    assert.equal(
      processStartDefault('win32', 1234, {
        winNative: () => WIN_NATIVE_UNAVAILABLE,
        execFile: () => {
          timeoutCalls += 1
          const err = new Error('timed out')
          err.code = 'ETIMEDOUT'
          throw err
        },
      }),
      undefined,
    )
    assert.equal(timeoutCalls, 1)

    // ENOENT on absolute SystemRoot powershell.exe falls back to bare powershell.exe.
    const prevSystemRoot = process.env.SystemRoot
    process.env.SystemRoot = 'C:\\Windows'
    try {
      const tried = []
      assert.equal(
        processStartDefault('win32', 1234, {
          winNative: () => WIN_NATIVE_UNAVAILABLE,
          execFile: (candidate) => {
            tried.push(candidate)
            if (tried.length === 1) {
              const err = new Error('missing')
              err.code = 'ENOENT'
              throw err
            }
            return '133500000000000002\r\n'
          },
        }),
        'win:133500000000000002',
      )
      assert.deepEqual(tried, [
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        'powershell.exe',
      ])
    } finally {
      if (prevSystemRoot === undefined) delete process.env.SystemRoot
      else process.env.SystemRoot = prevSystemRoot
    }
  })
})

describe('code-mode schema-utils cycle safety', () => {
  test('effectiveObjectSchema terminates on self-referential and mutually cyclic allOf schemas', () => {
    const selfCyclic = {
      type: 'object',
      properties: {
        name: { type: 'string' },
      },
      required: ['name'],
      allOf: [{ $ref: '#/$defs/Self' }],
      $defs: {
        Self: {
          type: 'object',
          properties: {
            count: { type: 'integer' },
          },
          allOf: [{ $ref: '#' }],
        },
      },
    }

    const effective = effectiveObjectSchema(selfCyclic, selfCyclic)
    assert.ok(effective, 'expected merged object schema')
    assert.equal(effective.properties.name.type, 'string')
    assert.equal(effective.properties.count.type, 'integer')
    assert.deepEqual(effective.required, ['name'])

    // Direct cyclic allOf object graph (without $ref) also terminates safely.
    const nodeA = { type: 'object', properties: { a: { type: 'string' } }, allOf: [] }
    const nodeB = { type: 'object', properties: { b: { type: 'boolean' } }, allOf: [nodeA] }
    nodeA.allOf.push(nodeB)

    const merged = effectiveObjectSchema(nodeA, nodeA)
    assert.ok(merged)
    assert.equal(merged.properties.a.type, 'string')
    assert.equal(merged.properties.b.type, 'boolean')
  })

  test('preflightScript and dryRunScript safely validate cyclic allOf tool schemas', async () => {
    const cyclicSchema = {
      type: 'object',
      properties: {
        path: { type: 'string' },
      },
      required: ['path'],
      allOf: [{ $ref: '#/$defs/Extra' }],
      $defs: {
        Extra: {
          type: 'object',
          properties: {
            limit: { type: 'integer' },
          },
          allOf: [{ $ref: '#' }],
        },
      },
    }
    const bindings = [{ dotPath: 'read', toolName: 'read', path: ['read'] }]
    const toolSchemas = { read: cyclicSchema }

    const preflightBad = preflightScript({
      code: 'await tools.read({ path: 123, limit: "bad" })',
      bindings,
      toolSchemas,
    })
    assert.equal(preflightBad.ok, false)
    assert.ok(preflightBad.diagnostics.some(d => d.message.includes('property "path" expects string')))
    assert.ok(preflightBad.diagnostics.some(d => d.message.includes('property "limit" expects integer')))

    const preflightGood = preflightScript({
      code: 'await tools.read({ path: "README.md", limit: 10 })',
      bindings,
      toolSchemas,
    })
    assert.equal(preflightGood.ok, true)

    const dryRunBad = await dryRunScript({
      workerPool: {
        runDryRun: async () => ({
          ok: true,
          truncated: false,
          recordedCalls: [{ toolName: 'read', dotPath: 'read', input: { value: { path: 42 }, tainted: false, taintedPaths: [] } }],
          unboundCalls: [],
        }),
      },
      code: 'await tools.read({ path: 42 })',
      bindings,
      toolSchemas,
    })
    assert.equal(dryRunBad.ok, false)
    assert.ok(dryRunBad.errors.some(e => e.message.includes('property "path" expects string')))
  })

  test('resolveRef, resolveSchemaNode, collectAllowedTypes, classifyJsValue, formatExpectedTypes, and normalizeToolSchemas work consistently', () => {
    const root = {
      $defs: {
        'a/b~c': { enum: ['x', 1, null] },
      },
    }
    const target = resolveRef('#/$defs/a~1b~0c', root)
    assert.deepEqual(target, { enum: ['x', 1, null] })
    assert.equal(resolveSchemaNode({ $ref: '#/$defs/a~1b~0c' }, root), target)
    assert.equal(formatExpectedTypes(collectAllowedTypes({ $ref: '#/$defs/a~1b~0c' }, root)), 'integer | null | string')
    assert.equal(classifyJsValue([1]), 'array')
    assert.equal(classifyJsValue(1.5), 'number')
    assert.equal(CLOSING_LINE, 'The script did not run; no tool was called.')

    const normalized = normalizeToolSchemas([{ name: 'demo', parameters: { type: 'object' } }])
    assert.deepEqual(normalized.get('demo'), { type: 'object' })
    assert.equal(normalizeTopLevelTools(['ask_user']).has('ask_user'), true)
    assert.equal(matchUnloadedPack(['mcp', 'my_srv', 'op'], 'mcp.my_srv.op', [{ packName: 'srv-pack', serverName: 'my-srv' }]), 'srv-pack')
  })
})

describe('http-bounded-text readBoundedText', () => {
  test('enforces UTF-8 byte limits on both streaming and non-streaming fallback responses', async () => {
    // 4 CJK characters = 4 UTF-16 code units, but 12 UTF-8 bytes.
    const cjk = '你好世界'
    assert.equal(cjk.length, 4)
    assert.equal(Buffer.byteLength(cjk, 'utf8'), 12)

    const fallbackTextRes = {
      headers: new Headers(),
      body: null,
      text: async () => cjk,
    }
    assert.equal(await readBoundedText(fallbackTextRes, 6, { onOverflow: 'null' }), null)
    await assert.rejects(
      () => readBoundedText(fallbackTextRes, 6, {
        overflowError: () => Object.assign(new Error('too big'), { code: 'x/overflow' }),
      }),
      err => err.code === 'x/overflow',
    )
    assert.equal(await readBoundedText(fallbackTextRes, 12, { onOverflow: 'null' }), cjk)

    const fallbackArrayBufRes = {
      headers: new Headers(),
      body: null,
      arrayBuffer: async () => Buffer.from(cjk, 'utf8'),
    }
    assert.equal(await readBoundedText(fallbackArrayBufRes, 6, { onOverflow: 'null' }), null)
    assert.equal(await readBoundedText(fallbackArrayBufRes, 12, { onOverflow: 'null' }), cjk)

    // Streaming response with multi-byte UTF-8 chunks.
    const encoder = new TextEncoder()
    let cancelled = false
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('你好')) // 6 bytes
        controller.enqueue(encoder.encode('世界')) // +6 = 12 bytes
      },
      cancel() {
        cancelled = true
      },
    })
    const streamRes = { headers: new Headers(), body: stream }
    assert.equal(await readBoundedText(streamRes, 8, { onOverflow: 'null' }), null)
    assert.equal(cancelled, true, 'oversized stream must be cancelled')
  })

  test('short-circuits and cancels body when content-length exceeds maxBytes', async () => {
    let cancelled = false
    const res = {
      headers: new Headers({ 'content-length': '2048' }),
      body: {
        cancel: async () => { cancelled = true },
        getReader: () => { throw new Error('reader should not be acquired') },
      },
    }
    assert.equal(await readBoundedText(res, 1024, { onOverflow: 'null' }), null)
    assert.equal(cancelled, true)

    cancelled = false
    await assert.rejects(
      () => readBoundedText(res, 1024, {
        overflowError: () => Object.assign(new Error('limit'), { code: 'DISCOVERY_FAILED' }),
      }),
      err => err.code === 'DISCOVERY_FAILED',
    )
    assert.equal(cancelled, true)
  })

  test('supports truncate overflow mode and stopWhen early termination with stream cancel', async () => {
    const encoder = new TextEncoder()
    let cancelled = false
    const truncStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('abcdef'))
        controller.enqueue(encoder.encode('ghijkl'))
      },
      cancel() {
        cancelled = true
      },
    })
    const truncated = await readBoundedText(
      { headers: new Headers({ 'content-length': '12' }), body: truncStream },
      5,
      { onOverflow: 'truncate' },
    )
    assert.equal(truncated, 'abcde')
    assert.equal(cancelled, true)

    // Streaming truncate at exact byte boundary (remaining === 0) flushes buffered bytes and cancels.
    let exactCancelled = false
    const cjkBytes = encoder.encode('你好') // 6 bytes
    const exactStream = new ReadableStream({
      start(controller) {
        controller.enqueue(cjkBytes.subarray(0, 4)) // '你' (3 bytes) + 1st byte of '好'
        controller.enqueue(cjkBytes.subarray(4)) // +2 bytes exceeds maxBytes=4 with remaining=0
      },
      cancel() {
        exactCancelled = true
      },
    })
    const exactTruncated = await readBoundedText(
      { headers: new Headers(), body: exactStream },
      4,
      { onOverflow: 'truncate' },
    )
    assert.equal(exactTruncated, '你\uFFFD')
    assert.equal(exactCancelled, true)

    // Streaming truncate with remaining > 0 completing a split UTF-8 codepoint across chunks.
    let splitCancelled = false
    const splitChunk2 = new Uint8Array([...cjkBytes.subarray(4), ...encoder.encode('extra')])
    const splitUtf8Stream = new ReadableStream({
      start(controller) {
        controller.enqueue(cjkBytes.subarray(0, 4)) // 4 bytes
        controller.enqueue(splitChunk2) // +7 bytes > maxBytes=6, remaining=2 completes '好'
      },
      cancel() {
        splitCancelled = true
      },
    })
    const splitTruncated = await readBoundedText(
      { headers: new Headers(), body: splitUtf8Stream },
      6,
      { onOverflow: 'truncate' },
    )
    assert.equal(splitTruncated, '你好')
    assert.equal(splitCancelled, true)

    let sseCancelled = false
    const sseStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"ok":true}\n\n'))
        controller.enqueue(encoder.encode('data: {"second":true}\n\n'))
      },
      cancel() {
        sseCancelled = true
      },
    })
    const sse = await readBoundedText(
      { headers: new Headers(), body: sseStream },
      1024,
      { onOverflow: 'truncate', stopWhen: text => /data:[^\n]+\n\n/.test(text) },
    )
    assert.equal(sse, 'data: {"ok":true}\n\n')
    assert.equal(sseCancelled, true)
  })
})

describe('IM parseRetryAfter (RFC 9110)', () => {
  test('parses numeric seconds and RFC 9110 HTTP-date headers consistently', () => {
    const now = Date.UTC(2026, 9, 21, 7, 28, 0, 0) // Wed, 21 Oct 2026 07:28:00 GMT

    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '5' }), now), 5)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': ' 2.5 ' }), now), 2.5)

    // Future HTTP-date: exact 10s ahead
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:10 GMT' }), now), 10)
    // Future HTTP-date: 250ms ahead rounds up to 1s via Math.ceil
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:01 GMT' }), now + 750), 1)

    // Boundary (now), past date, zero, negative, non-finite, malformed, and missing headers return undefined
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:27:50 GMT' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '0' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '-3' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Infinity' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'not-a-date' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '   ' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers(), now), undefined)
    assert.equal(parseRetryAfter(null, now), undefined)
  })
})
