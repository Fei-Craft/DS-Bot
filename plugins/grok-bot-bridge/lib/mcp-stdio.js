// Minimal MCP stdio framing and JSON-RPC handling, zero dependencies.
// stdout carries ONLY protocol messages — log lines belong on stderr, which
// this module never touches. Supports both Content-Length framed messages and
// newline-delimited JSON; the framing of the first valid message wins.
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024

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

export function serveStdio({ handleRequest, onParseError = () => {} }) {
  let buffer = Buffer.alloc(0)
  let framing = null // 'headers' | 'lines', locked by the first valid message
  let closed = false

  function writeMessage(message) {
    if (closed) return
    const text = JSON.stringify(message)
    if (framing === 'headers') {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(text, 'utf8')}\r\n\r\n${text}`)
    } else {
      process.stdout.write(`${text}\n`)
    }
  }

  async function dispatch(message) {
    if (!isRequestLike(message)) {
      if (message?.id !== undefined) writeMessage(jsonRpcError(message.id, -32600, 'invalid request'))
      return
    }
    if (message.id === undefined) {
      // Notification — handle for side effects, never respond.
      try {
        await handleRequest(message, null)
      } catch { /* notifications are fire-and-forget */ }
      return
    }
    try {
      const result = await handleRequest(message, 'respond')
      if (result !== undefined) writeMessage(jsonRpcResult(message.id, result))
    } catch (error) {
      const code = typeof error?.rpcCode === 'number' ? error.rpcCode : -32603
      writeMessage(jsonRpcError(message.id, code, String(error?.message ?? 'internal error').slice(0, 500)))
    }
  }

  function tryExtractHeaders() {
    const text = buffer.toString('utf8')
    const end = text.indexOf('\r\n\r\n')
    if (end === -1) {
      if (text.length > 8192 && !text.includes('\r\n')) {
        buffer = Buffer.alloc(0)
        return undefined
      }
      return undefined // need more data
    }
    const header = text.slice(0, end)
    const bodyStart = Buffer.byteLength(header, 'utf8') + 4
    const match = /content-length\s*:\s*(\d+)/i.exec(header)
    if (!match) {
      buffer = buffer.subarray(bodyStart)
      return null
    }
    const length = Number(match[1])
    if (!Number.isFinite(length) || length > MAX_MESSAGE_BYTES) {
      buffer = buffer.subarray(bodyStart)
      return null
    }
    if (buffer.length < bodyStart + length) return undefined
    const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
    buffer = buffer.subarray(bodyStart + length)
    return body
  }

  function tryExtractLine() {
    const index = buffer.indexOf(0x0a)
    if (index === -1) return undefined
    const line = buffer.subarray(0, index).toString('utf8').trim()
    buffer = buffer.subarray(index + 1)
    if (line === '') return null
    if (line.length * 2 > MAX_MESSAGE_BYTES) return null
    return line
  }

  // Framing detection, locked by the first message: bare JSON starts with
  // '{' or '[' → newline mode; a Content-Length header → framed mode. Bytes
  // that are still only a prefix of the header name are inconclusive.
  function detectFraming() {
    if (framing !== null) return
    const peek = buffer.subarray(0, 64).toString('utf8').replace(/^\s+/, '')
    if (peek === '') return
    if (peek.startsWith('{') || peek.startsWith('[')) {
      framing = 'lines'
      return
    }
    if (/^content-length\s*:/i.test(peek)) {
      framing = 'headers'
      return
    }
    const lower = peek.toLowerCase()
    if (lower.length < 14 && 'content-length'.startsWith(lower)) return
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
      void dispatch(message)
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    if (buffer.length > MAX_MESSAGE_BYTES * 2) {
      buffer = buffer.subarray(buffer.length - MAX_MESSAGE_BYTES)
    }
    pump()
  })
  process.stdin.on('end', () => { closed = true })
  process.stdin.resume()

  return {
    close() {
      closed = true
    },
  }
}

export { jsonRpcError, jsonRpcResult }
