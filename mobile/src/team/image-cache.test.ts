import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clearAllImageCaches, fetchChatImage, fetchMarkdownImage, markdownImageCache, photoFromCachedImage, previewImageCache, retainImageEntry } from './image-cache.ts'

test('fetchChatImage deduplicates concurrent requests, bounds concurrency to 3, and caches binary responses', async () => {
  clearAllImageCaches()
  let active = 0
  let maxActive = 0
  let totalCalls = 0

  const callBinary = async (_endpoint: string, payload: unknown) => {
    totalCalls += 1
    active += 1
    if (active > maxActive) maxActive = active
    await new Promise(resolve => setTimeout(resolve, 15))
    active -= 1
    const id = (payload as { attachmentId: string }).attachmentId
    return {
      value: { mime: 'image/jpeg', preview: true } as never,
      binary: new TextEncoder().encode(`img:${id}`),
    }
  }

  // Fire 6 distinct images + 2 duplicates simultaneously.
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'a', 'b']
  const uris = await Promise.all(ids.map(id => fetchChatImage(
    async () => { throw new Error('expected binary') },
    callBinary,
    'sess-1',
    id,
    true,
  )))

  assert.equal(totalCalls, 6, 'duplicate in-flight requests must be coalesced')
  assert.ok(maxActive <= 3, `expected max 3 concurrent fetches, saw ${maxActive}`)
  assert.equal(uris[0], uris[6])
  assert.equal(uris[1], uris[7])
  assert.equal(previewImageCache.size(), 6)

  // Subsequent fetch hits LRU cache with zero RPCs.
  await fetchChatImage(async () => { throw new Error('unexpected') }, callBinary, 'sess-1', 'a', true)
  assert.equal(totalCalls, 6)
  clearAllImageCaches()
})

test('fetchMarkdownImage requests preview first and supports unchanged rev refresh', async () => {
  clearAllImageCaches()
  const payloads: unknown[] = []
  const callBinary = async (_endpoint: string, payload: unknown) => {
    payloads.push(payload)
    const p = payload as { knownRev?: string; preview?: boolean }
    if (p.knownRev === '100:abc:p') {
      return { value: { mime: 'image/jpeg', unchanged: true, preview: true, rev: '100:abc:p' } as never }
    }
    return {
      value: { mime: 'image/jpeg', preview: p.preview === true, rev: p.preview ? '100:abc:p' : '100:abc' } as never,
      binary: new Uint8Array([1, 2, 3, 4]),
    }
  }

  const first = await fetchMarkdownImage(async () => null, callBinary, {
    sessionId: 's1', path: './chart.png', preview: true,
  }, 's1::./chart.png')
  assert.equal(first?.isPreview, true)
  assert.equal(first?.rev, '100:abc:p')

  const refreshed = await fetchMarkdownImage(async () => null, callBinary, {
    sessionId: 's1', path: './chart.png', preview: true, knownRev: first?.rev,
  }, 's1::./chart.png')
  assert.equal(refreshed, first, 'unchanged refresh must reuse the same refcounted cache entry object')
  assert.equal(payloads.length, 2)

  // If the cache entry is evicted while a conditional request is sent, unchanged: true triggers a clean retry without knownRev.
  clearAllImageCaches()
  const recovered = await fetchMarkdownImage(async () => null, callBinary, {
    sessionId: 's1', path: './chart.png', preview: true, knownRev: '100:abc:p',
  }, 's1::./chart.png')
  assert.ok(recovered?.uri !== undefined, 'must recover from unchanged response after LRU eviction')
  assert.equal(payloads.length, 4)
  clearAllImageCaches()
})

test('retainImageEntry defers Blob URL revocation until the last mounted consumer releases', async () => {
  clearAllImageCaches()
  const revoked: string[] = []
  const origRevoke = URL.revokeObjectURL
  URL.revokeObjectURL = (url: string) => { revoked.push(url) }
  try {
    const entry = { uri: 'blob:test-1', bytes: 1024, objectUrl: true, at: Date.now() }
    markdownImageCache.set('k1', entry)
    const releaseA = retainImageEntry(entry)
    const releaseB = retainImageEntry(entry)

    // Clearing the cache while mounted must NOT revoke yet.
    clearAllImageCaches()
    assert.deepEqual(revoked, [])

    releaseA()
    assert.deepEqual(revoked, [])

    // Final release triggers revocation once and clears entry.uri so revoked blob URLs are never reused.
    releaseB()
    assert.deepEqual(revoked, ['blob:test-1'])
    assert.equal(entry.uri, undefined)
    assert.equal(entry.objectUrl, false)
    releaseB()
    assert.deepEqual(revoked, ['blob:test-1'])

    // Immediate revocation on cache clear (when refCount === 0) also clears entry.uri before any async retain.
    const unheld = { uri: 'blob:test-2', bytes: 1024, objectUrl: true, at: Date.now() }
    markdownImageCache.set('k2', unheld)
    clearAllImageCaches()
    assert.deepEqual(revoked, ['blob:test-1', 'blob:test-2'])
    assert.equal(unheld.uri, undefined)
    assert.equal(unheld.objectUrl, false)
  } finally {
    URL.revokeObjectURL = origRevoke
  }
})

test('fetchChatImage reassembles chunked binary responses seamlessly', async () => {
  clearAllImageCaches()
  const part0 = new Uint8Array([1, 2, 3, 4])
  const part1 = new Uint8Array([5, 6, 7])
  const callBinary = async (_endpoint: string, payload: unknown) => {
    const p = payload as { offset?: number; chunkable?: boolean }
    if (p.offset === undefined) {
      assert.equal(p.chunkable, true)
      return { value: { mime: 'image/png', size: 7, nextOffset: 4, done: false } as never, binary: part0 }
    }
    assert.equal(p.offset, 4)
    return { value: { mime: 'image/png', size: 7, nextOffset: 7, done: true } as never, binary: part1 }
  }
  const uri = await fetchChatImage(async () => { throw new Error('expected binary') }, callBinary, 's-chunk', 'att-big', false)
  assert.ok(uri.startsWith('data:image/png;base64,'))
  const decoded = Buffer.from(uri.slice('data:image/png;base64,'.length), 'base64')
  assert.deepEqual(decoded, Buffer.from([1, 2, 3, 4, 5, 6, 7]))
  clearAllImageCaches()
})

test('photoFromCachedImage extracts Photo from native data URIs and Web off-heap Blobs', async () => {
  const nativeEntry = { uri: 'data:image/png;base64,QUJD', mime: 'image/png', bytes: 4, objectUrl: false, at: 1 }
  assert.deepEqual(photoFromCachedImage(nativeEntry, 'shot.png'), { mime: 'image/png', data: 'QUJD', name: 'shot.png' })

  const blob = new Blob(['webp-bytes'], { type: 'image/webp' })
  const webEntry = { uri: 'blob:http://localhost/1', mime: 'image/webp', blob, bytes: 10, objectUrl: true, at: 1 }
  const fromBlob = photoFromCachedImage(webEntry, 'chart.webp')
  assert.equal(fromBlob?.mime, 'image/webp')
  assert.equal(fromBlob?.name, 'chart.webp')
  assert.equal(fromBlob?.blob, blob)
  assert.equal(await fromBlob?.blob?.text(), 'webp-bytes')

  assert.equal(photoFromCachedImage({ uri: 'https://example.com/a.png', bytes: 0, objectUrl: false, at: 1 }), undefined)
  assert.equal(photoFromCachedImage({ uri: 'data:image/png;base64,', bytes: 0, objectUrl: false, at: 1 }), undefined)
  assert.equal(photoFromCachedImage(null), undefined)
})

test('fetchMarkdownImage decodes base64 UTF-8 image/svg+xml payloads with multi-byte characters', async () => {
  clearAllImageCaches()
  const expectedSvg = '<svg xmlns="http://www.w3.org/2000/svg"><text>架构图 · café 🚀</text></svg>'
  const base64Svg = Buffer.from(expectedSvg, 'utf8').toString('base64')

  const entry = await fetchMarkdownImage(
    async () => ({ mime: 'image/svg+xml', bytes: base64Svg, rev: 'svg-rev-1' }),
    undefined,
    { sessionId: 's-svg', path: './diagram.svg', preview: false },
    's-svg::./diagram.svg',
  )

  assert.equal(entry?.mime, 'image/svg+xml')
  assert.equal(entry?.svg, expectedSvg)
  assert.equal(entry?.rev, 'svg-rev-1')
  assert.equal(entry?.bytes, expectedSvg.length)
  assert.equal(entry?.objectUrl, false)
  clearAllImageCaches()
})

test('P2-16: fetchMarkdownImage reassembles multi-chunk image/svg+xml before UTF-8 decoding (binary & base64 JSON)', async () => {
  clearAllImageCaches()
  const expectedSvg = `<svg xmlns="http://www.w3.org/2000/svg"><text>架构图 · café 🚀 ${'x'.repeat(200)}</text></svg>`
  const fullBytes = new TextEncoder().encode(expectedSvg)
  // Cut deliberately inside the multi-byte UTF-8 sequence for "架构图" so decoding chunk 0 alone would corrupt it.
  const cut1 = expectedSvg.indexOf('构') + 2
  const cut2 = cut1 + 50
  const chunks = [
    fullBytes.slice(0, cut1),
    fullBytes.slice(cut1, cut2),
    fullBytes.slice(cut2),
  ]

  // 1. Binary chunked SVG
  const binaryOffsets: (number | undefined)[] = []
  const callBinary = async (_endpoint: string, payload: unknown) => {
    const p = payload as { offset?: number }
    binaryOffsets.push(p.offset)
    if (p.offset === undefined) {
      return { value: { mime: 'image/svg+xml', rev: 'big-svg-1', size: fullBytes.byteLength, nextOffset: cut1, done: false } as never, binary: chunks[0] }
    }
    if (p.offset === cut1) {
      return { value: { mime: 'image/svg+xml', rev: 'big-svg-1', size: fullBytes.byteLength, nextOffset: cut2, done: false } as never, binary: chunks[1] }
    }
    assert.equal(p.offset, cut2)
    return { value: { mime: 'image/svg+xml', rev: 'big-svg-1', size: fullBytes.byteLength, nextOffset: fullBytes.byteLength, done: true } as never, binary: chunks[2] }
  }
  const binEntry = await fetchMarkdownImage(
    async () => { throw new Error('expected binary') },
    callBinary,
    { sessionId: 's-svg-bin', path: './big.svg', preview: false },
    's-svg-bin::./big.svg',
  )
  assert.deepEqual(binaryOffsets, [undefined, cut1, cut2])
  assert.equal(binEntry?.mime, 'image/svg+xml')
  assert.equal(binEntry?.svg, expectedSvg)
  assert.equal(binEntry?.rev, 'big-svg-1')

  // 2. Base64 JSON chunked SVG
  const jsonOffsets: (number | undefined)[] = []
  const callJson = async (_endpoint: string, payload: unknown) => {
    const p = payload as { offset?: number }
    jsonOffsets.push(p.offset)
    if (p.offset === undefined) {
      return { mime: 'image/svg+xml', rev: 'big-svg-2', bytes: Buffer.from(chunks[0]).toString('base64'), size: fullBytes.byteLength, nextOffset: cut1, done: false }
    }
    if (p.offset === cut1) {
      return { mime: 'image/svg+xml', rev: 'big-svg-2', bytes: Buffer.from(chunks[1]).toString('base64'), size: fullBytes.byteLength, nextOffset: cut2, done: false }
    }
    return { mime: 'image/svg+xml', rev: 'big-svg-2', bytes: Buffer.from(chunks[2]).toString('base64'), size: fullBytes.byteLength, nextOffset: fullBytes.byteLength, done: true }
  }
  const jsonEntry = await fetchMarkdownImage(
    callJson,
    undefined,
    { sessionId: 's-svg-json', path: './big-json.svg', preview: false },
    's-svg-json::./big-json.svg',
  )
  assert.deepEqual(jsonOffsets, [undefined, cut1, cut2])
  assert.equal(jsonEntry?.mime, 'image/svg+xml')
  assert.equal(jsonEntry?.svg, expectedSvg)
  clearAllImageCaches()
})

test('fetchMarkdownImage does not overwrite or revoke a full-res cache entry when a slower chunked preview finishes later', async () => {
  clearAllImageCaches()
  const revoked: string[] = []
  const origRevoke = URL.revokeObjectURL
  URL.revokeObjectURL = (url: string) => { revoked.push(url) }
  try {
    let releasePreviewChunk1!: () => void
    const chunk0Done = new Promise<void>(resolve => {
      // resolved once preview chunk 0 has been returned and chunk 1 is paused
      setTimeout(resolve, 0)
    })
    let signalChunk0!: () => void
    const waitChunk0 = new Promise<void>(resolve => { signalChunk0 = resolve })
    const waitChunk1 = new Promise<void>(resolve => { releasePreviewChunk1 = resolve })

    const callBinary = async (_endpoint: string, payload: unknown) => {
      const p = payload as { preview?: boolean; offset?: number }
      if (p.preview === true) {
        if (p.offset === undefined) {
          signalChunk0()
          return {
            value: { mime: 'image/jpeg', preview: true, rev: '500:samehash:p', size: 6, nextOffset: 3, done: false } as never,
            binary: new Uint8Array([1, 2, 3]),
          }
        }
        await waitChunk1
        return {
          value: { mime: 'image/jpeg', preview: true, rev: '500:samehash:p', size: 6, nextOffset: 6, done: true } as never,
          binary: new Uint8Array([4, 5, 6]),
        }
      }
      return {
        value: { mime: 'image/png', preview: false, rev: '500:samehash', size: 8, done: true } as never,
        binary: new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]),
      }
    }

    const cacheKey = 's-race::./diagram.png'
    const previewPromise = fetchMarkdownImage(
      async () => { throw new Error('expected binary') },
      callBinary,
      { sessionId: 's-race', path: './diagram.png', preview: true },
      cacheKey,
    )
    await waitChunk0
    await chunk0Done

    // Full-res image arrives while the preview is still waiting on chunk 1.
    const fullEntry = await fetchMarkdownImage(
      async () => { throw new Error('expected binary') },
      callBinary,
      { sessionId: 's-race', path: './diagram.png', preview: false },
      cacheKey,
    )
    assert.equal(fullEntry?.isPreview, false)
    assert.equal(fullEntry?.rev, '500:samehash')

    // Now let the slower chunked preview finish — it must reuse the cached full-res entry untouched.
    releasePreviewChunk1()
    const previewResult = await previewPromise
    assert.equal(previewResult, fullEntry, 'late chunked preview must return existing full-res entry')
    assert.equal(markdownImageCache.get(cacheKey), fullEntry, 'cache must retain the full-res entry')
    assert.equal(markdownImageCache.get(cacheKey)?.isPreview, false)
    assert.deepEqual(revoked, [], 'full-res entry must never be revoked by a late preview')
  } finally {
    URL.revokeObjectURL = origRevoke
    clearAllImageCaches()
  }
})

test('clearAllImageCaches invalidates in-flight markdown and chat image fetches without poisoning caches or leaking Blob URLs', async () => {
  clearAllImageCaches()
  const revoked: string[] = []
  const origRevoke = URL.revokeObjectURL
  URL.revokeObjectURL = (url: string) => { revoked.push(url) }
  try {
    let releaseMd!: () => void
    let releaseChat!: () => void
    let mdCalls = 0
    let chatCalls = 0

    const mdPending = fetchMarkdownImage(
      async () => {
        mdCalls += 1
        if (mdCalls === 1) await new Promise<void>(resolve => { releaseMd = resolve })
        return { mime: 'image/png', rev: `rev-${mdCalls}`, bytes: Buffer.from([1, 2, 3]).toString('base64') }
      },
      undefined,
      { sessionId: 's-gen', path: './shot.png', preview: false },
      's-gen::./shot.png',
    )
    const chatPending = fetchChatImage(
      async () => {
        chatCalls += 1
        if (chatCalls === 1) await new Promise<void>(resolve => { releaseChat = resolve })
        return { mime: 'image/png', data: Buffer.from([4, 5, 6]).toString('base64') }
      },
      undefined,
      's-gen',
      'att-gen',
      true,
    )

    // Allow both RPCs to start, then clear all caches (e.g. host switch / unpair).
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(mdCalls, 1)
    assert.equal(chatCalls, 1)
    clearAllImageCaches()

    // A fresh request after clear must NOT coalesce onto the stale pre-clear in-flight promise.
    const freshMd = await fetchMarkdownImage(
      async () => {
        mdCalls += 1
        return { mime: 'image/png', rev: 'rev-fresh', bytes: Buffer.from([9, 9]).toString('base64') }
      },
      undefined,
      { sessionId: 's-gen', path: './shot.png', preview: false },
      's-gen::./shot.png',
    )
    assert.equal(mdCalls, 2)
    assert.equal(freshMd?.rev, 'rev-fresh')

    // Now resolve the stale pre-clear RPCs: neither may overwrite caches or leak entries.
    releaseMd()
    releaseChat()
    const staleMd = await mdPending
    await chatPending
    assert.equal(staleMd, null, 'stale pre-clear markdown fetch must return null')
    assert.equal(markdownImageCache.get('s-gen::./shot.png')?.rev, 'rev-fresh', 'stale markdown fetch must not overwrite fresh cache entry')
    assert.equal(previewImageCache.get('s-gen:att-gen'), undefined, 'stale chat fetch must not repopulate cleared cache')
    assert.deepEqual(revoked, [])
  } finally {
    URL.revokeObjectURL = origRevoke
    clearAllImageCaches()
  }
})
