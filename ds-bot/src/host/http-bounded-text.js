// Shared UTF-8 byte-bounded HTTP response text reader.
// Checks declared `content-length`, counts UTF-8 bytes across streaming chunks
// and non-streaming fallbacks, cancels oversized or early-stopped streams, and
// lets callers choose how overflow is handled (`'throw'`, `'truncate'`, or `'null'`).

export async function readBoundedText(
  response,
  maxBytes,
  {
    onOverflow = 'throw',
    overflowError = () => new Error(`Response exceeded ${maxBytes} bytes`),
    stopWhen,
  } = {},
) {
  const rawLength = response?.headers?.get?.('content-length')
  const declared = rawLength != null && rawLength !== '' ? Number(rawLength) : Number.NaN
  if (onOverflow !== 'truncate' && Number.isFinite(declared) && declared > maxBytes) {
    await response?.body?.cancel?.().catch(() => {})
    if (onOverflow === 'null') return null
    throw overflowError()
  }

  if (!response?.body || typeof response.body.getReader !== 'function') {
    if (typeof response?.text === 'function') {
      const text = await response.text()
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        if (onOverflow === 'null') return null
        if (onOverflow === 'truncate') {
          return new TextDecoder().decode(Buffer.from(text, 'utf8').subarray(0, maxBytes))
        }
        throw overflowError()
      }
      return text
    }
    if (typeof response?.arrayBuffer === 'function') {
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.byteLength > maxBytes) {
        if (onOverflow === 'null') return null
        if (onOverflow === 'truncate') {
          return new TextDecoder().decode(buffer.subarray(0, maxBytes))
        }
        throw overflowError()
      }
      return buffer.toString('utf8')
    }
    return ''
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let total = 0
  let completed = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        completed = true
        break
      }
      const chunk = value instanceof Uint8Array ? value : Buffer.from(value ?? '')
      const byteLength = chunk.byteLength
      if (total + byteLength > maxBytes) {
        if (onOverflow === 'null') return null
        if (onOverflow === 'truncate') {
          const remaining = maxBytes - total
          if (remaining > 0) {
            text += decoder.decode(chunk.subarray(0, remaining), { stream: false })
            return text
          }
          break
        }
        throw overflowError()
      }
      total += byteLength
      text += decoder.decode(chunk, { stream: true })
      if (typeof stopWhen === 'function' && stopWhen(text)) break
    }
    text += decoder.decode()
  } finally {
    if (!completed) {
      await reader.cancel?.().catch(() => {})
    }
    try { reader.releaseLock?.() } catch {}
  }
  return text
}
