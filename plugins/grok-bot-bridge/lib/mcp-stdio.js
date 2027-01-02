// Minimal MCP stdio framing and JSON-RPC handling, zero dependencies.
// stdout carries ONLY protocol messages — log lines belong on stderr, which
// this module never touches. Supports both Content-Length framed messages and
// newline-delimited JSON; the framing of the first valid message wins.
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024
const MAX_PREAMBLE_BYTES = 64 * 1024

function isRequestLike(message) {
  return message !== null
    && typeof message === 'object'
    && !Array.isArray(message)
    && typeof message.method === 'string'
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

export function serveStdio({ handleRequest, onParseError = () => {}, input = process.stdin, output = process.stdout }) {
  let buffer = Buffer.alloc(0)
  let framing = null // 'headers' | 'lines', locked by the first valid message
  let preambleBytes = 0
  let closed = false
  let stdinEnded = false
  let skipBytes = 0
  let discardLine = false
  const inFlight = new Set()
  const inFlightRequests = new Map() // requestId -> { controller, cancelled }
  const eofController = new AbortController()
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })

  function maybeResolveDone() {
    if (stdinEnded && inFlight.size === 0) {
      closed = true
      resolveDone()
    }
  }

  function writeMessage(message) {
    if (closed || output.destroyed || output.writableEnded) return
    const text = JSON.stringify(message)
    try {
      if (framing === 'headers') {
        output.write(`Content-Length: ${Buffer.byteLength(text, 'utf8')}\r\n\r\n${text}`)
      } else {
        output.write(`${text}\n`)
      }
    } catch { /* broken stdout pipe during shutdown */ }
  }

  function cancelRequestById(requestId, reason) {
    if (requestId === undefined || requestId === null) return
    const entry = inFlightRequests.get(requestId)
    if (!entry) return
    entry.cancelled = true
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new Error(reason))
    }
  }

  async function dispatch(message) {
    if (!isRequestLike(message)) {
      if (message?.id !== undefined) writeMessage(jsonRpcError(message.id, -32600, 'invalid request'))
      return
    }
    if (message.id === undefined) {
      if (message.method === 'notifications/cancelled') {
        const reason = typeof message.params?.reason === 'string' && message.params.reason.trim() !== ''
          ? message.params.reason
          : 'request cancelled'
        cancelRequestById(message.params?.requestId, reason)
      }
      // Notification — handle for side effects, never respond.
      try {
        await handleRequest(message, null, {})
      } catch { /* notifications are fire-and-forget */ }
      return
    }
    const controller = new AbortController()
    const entry = { controller, cancelled: false }
    inFlightRequests.set(message.id, entry)
    try {
      const result = await handleRequest(message, 'respond', {
        signal: controller.signal,
        eofSignal: eofController.signal,
      })
      if (!entry.cancelled && result !== undefined) writeMessage(jsonRpcResult(message.id, result))
    } catch (error) {
      if (entry.cancelled) return
      const code = typeof error?.rpcCode === 'number' ? error.rpcCode : -32603
      writeMessage(jsonRpcError(message.id, code, String(error?.message ?? 'internal error').slice(0, 500)))
    } finally {
      if (inFlightRequests.get(message.id) === entry) {
        inFlightRequests.delete(message.id)
      }
    }
  }

  function startDispatch(message) {
    const task = dispatch(message).finally(() => {
      inFlight.delete(task)
      maybeResolveDone()
    })
    inFlight.add(task)
  }

  function tryExtractHeaders() {
    const end = buffer.indexOf('\r\n\r\n')
    if (end === -1) {
      if (buffer.length > 8192) {
        buffer = Buffer.alloc(0)
        writeMessage(jsonRpcError(null, -32600, 'invalid request'))
      }
      return undefined // need more data
    }
    const header = buffer.subarray(0, end).toString('utf8')
    const bodyStart = end + 4
    const match = /content-length\s*:\s*(\d+)/i.exec(header)
    if (!match) {
      buffer = buffer.subarray(bodyStart)
      writeMessage(jsonRpcError(null, -32600, 'missing Content-Length header'))
      return null
    }
    const length = Number(match[1])
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_MESSAGE_BYTES) {
      const remainingInBuf = buffer.length - bodyStart
      if (Number.isSafeInteger(length) && length > remainingInBuf) {
        skipBytes = length - remainingInBuf
        buffer = Buffer.alloc(0)
      } else if (Number.isSafeInteger(length) && length >= 0) {
        buffer = buffer.subarray(bodyStart + length)
      } else {
        buffer = Buffer.alloc(0)
      }
      writeMessage(jsonRpcError(null, -32600, 'message exceeds maximum size'))
      return null
    }
    if (buffer.length < bodyStart + length) return undefined
    const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
    buffer = buffer.subarray(bodyStart + length)
    return body
  }

  function tryExtractLine() {
    const index = buffer.indexOf(0x0a)
    if (index === -1) {
      if (buffer.length > MAX_MESSAGE_BYTES) {
        buffer = Buffer.alloc(0)
        discardLine = true
        writeMessage(jsonRpcError(null, -32600, 'message exceeds maximum size'))
      }
      return undefined
    }
    const lineBuf = buffer.subarray(0, index)
    buffer = buffer.subarray(index + 1)
    if (lineBuf.length > MAX_MESSAGE_BYTES) {
      writeMessage(jsonRpcError(null, -32600, 'message exceeds maximum size'))
      return null
    }
    const line = lineBuf.toString('utf8').trim()
    if (line === '') return null
    return line
  }

  // Framing detection, locked by the first message: strip leading ASCII
  // whitespace directly from `buffer` (bounded by MAX_PREAMBLE_BYTES so
  // whitespace-only input can never wedge detection or grow memory unbounded),
  // then inspect: '{'/'[' → newline mode; Content-Length/Content-Type header →
  // framed mode. Wait for ':' or '\n' while the leading bytes are still a
  // prefix of a header name (including the exact 14-byte 'Content-Length'
  // boundary and any horizontal whitespace before ':').
  function detectFraming() {
    if (framing !== null) return
    let start = 0
    while (start < buffer.length) {
      const byte = buffer[start]
      if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
        start += 1
      } else {
        break
      }
    }
    if (start > 0) {
      preambleBytes += start
      buffer = buffer.subarray(start)
      if (preambleBytes > MAX_PREAMBLE_BYTES) {
        preambleBytes = 0
        buffer = Buffer.alloc(0)
        writeMessage(jsonRpcError(null, -32600, 'invalid request'))
        return
      }
    }
    if (buffer.length === 0) return
    const peek = buffer.subarray(0, 256).toString('utf8')
    if (peek.startsWith('{') || peek.startsWith('[')) {
      framing = 'lines'
      return
    }
    if (/^content-(?:length|type)[ \t]*:/i.test(peek)) {
      framing = 'headers'
      return
    }
    const lower = peek.toLowerCase()
    if ('content-length'.startsWith(lower) || 'content-type'.startsWith(lower)) return
    if (buffer.length <= 256 && /^content-(?:length|type)[ \t]*$/i.test(peek)) return
    framing = 'lines' // anything else is a malformed line — report a parse error
  }

  function pump() {
    detectFraming()
    for (;;) {
      let raw
      if (framing === 'headers') {
        raw = tryExtractHeaders()
      } else if (framing === 'lines') {
        raw = tryExtractLine()
      } else {
        return
      }
      if (raw === undefined) return
      if (raw === null) continue
      let message
      try {
        message = JSON.parse(raw)
      } catch {
        onParseError()
        writeMessage(jsonRpcError(null, -32700, 'parse error'))
        continue
      }
      startDispatch(message)
    }
  }

  function onInputClosed() {
    if (stdinEnded) return
    stdinEnded = true
    if (!eofController.signal.aborted) {
      eofController.abort(new Error('stdin closed'))
    }
    maybeResolveDone()
  }

  input.on('data', (chunk) => {
    let incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (skipBytes > 0) {
      if (incoming.length <= skipBytes) {
        skipBytes -= incoming.length
        return
      }
      incoming = incoming.subarray(skipBytes)
      skipBytes = 0
    }
    if (discardLine) {
      const nl = incoming.indexOf(0x0a)
      if (nl === -1) return
      incoming = incoming.subarray(nl + 1)
      discardLine = false
    }
    if (incoming.length === 0) return
    buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming])
    pump()
  })
  input.on('end', onInputClosed)
  input.on('close', onInputClosed)
  input.resume()

  return {
    done,
    close() {
      closed = true
      onInputClosed()
      resolveDone()
    },
  }
}

export { jsonRpcError, jsonRpcResult }
