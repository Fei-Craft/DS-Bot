// Low-level concurrent WebSocket CDP transport with bounded timeouts,
// session routing, and a ring-buffered event log.
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import { BROWSER_ERROR_CODES, BrowserEngineError, redactSensitiveText } from './errors.js'

export const DEFAULT_RESPONSE_TIMEOUT_MS = 15_000
export const SESSION_SETUP_WAIT_MS = 2_000
export const SESSION_TTL_MS = 2_000
export const MAX_BUFFERED_EVENTS = 10_000

const CLOSED_SESSION_RE = /session with given id not found|session not found|target .* closed|target closed|detached while command was in flight|no target with given id|inspected target navigated or closed|unknown target session|browser tab is closed/i

export function isSessionClosedCdpError(error) {
  const msg = String(error?.message ?? error ?? '')
  return CLOSED_SESSION_RE.test(msg)
}

export class CdpTransport extends EventEmitter {
  #ws = null
  #url = ''
  #nextId = 0
  #pending = new Map()
  #closed = false
  #closeError = null
  #eventBuffer = []
  #droppedEvents = 0
  #maxBufferedEvents
  #defaultTimeoutMs
  #sessionLastSeen = new Map()

  constructor({
    defaultTimeoutMs = DEFAULT_RESPONSE_TIMEOUT_MS,
    maxBufferedEvents = MAX_BUFFERED_EVENTS,
  } = {}) {
    super()
    this.setMaxListeners(128)
    this.#defaultTimeoutMs = defaultTimeoutMs
    this.#maxBufferedEvents = maxBufferedEvents
  }

  get url() { return this.#url }
  get closed() { return this.#closed }
  get connected() { return !this.#closed && this.#ws !== null && this.#ws.readyState === WebSocket.OPEN }
  get droppedEventCount() { return this.#droppedEvents }
  get bufferedEvents() { return this.#eventBuffer }

  /**
   * Connect to a CDP WebSocket endpoint (`ws://127.0.0.1:...`).
   * @param {string} wsUrl
   * @param {{ connectTimeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async connect(wsUrl, { connectTimeoutMs = 10_000, signal } = {}) {
    if (this.#closed) {
      throw new BrowserEngineError(BROWSER_ERROR_CODES.TARGET_CLOSED, 'CDP transport is already closed.', { retryability: 'transient' })
    }
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Aborted'))
    }
    this.#url = wsUrl
    const ws = new WebSocket(wsUrl, {
      perMessageDeflate: false,
      maxPayload: 256 * 1024 * 1024,
    })
    this.#ws = ws

    await new Promise((resolve, reject) => {
      let settled = false
      const finish = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.off('open', onOpen)
        ws.off('error', onErr)
        ws.off('close', onCloseBeforeOpen)
        if (onAbort && signal) signal.removeEventListener('abort', onAbort)
        if (err) {
          // Attach a silent sink so any trailing async socket error emitted while the failed,
          // aborted, or timed-out handshake tears down never becomes an unhandled 'error' event.
          if (ws.listenerCount('error') === 0) ws.on('error', () => {})
          reject(err)
        } else {
          resolve()
        }
      }
      const onOpen = () => finish(null)
      const onErr = (err) => finish(new BrowserEngineError(
        BROWSER_ERROR_CODES.TARGET_CLOSED,
        `Failed to connect CDP WebSocket: ${redactSensitiveText(err?.message ?? err)}`,
        { retryability: 'transient', cause: err },
      ))
      const onCloseBeforeOpen = (code) => finish(new BrowserEngineError(
        BROWSER_ERROR_CODES.TARGET_CLOSED,
        `CDP WebSocket closed before open (code ${code}).`,
        { retryability: 'transient' },
      ))
      const onAbort = () => {
        finish(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Aborted')))
        try { ws.terminate() } catch {}
      }
      const timer = setTimeout(() => {
        finish(new BrowserEngineError(
          BROWSER_ERROR_CODES.CDP_TIMEOUT,
          `Timed out connecting to CDP endpoint after ${connectTimeoutMs}ms.`,
          { retryability: 'transient' },
        ))
        try { ws.terminate() } catch {}
      }, connectTimeoutMs)
      timer.unref?.()

      ws.once('open', onOpen)
      ws.once('error', onErr)
      ws.once('close', onCloseBeforeOpen)
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
    })

    ws.on('message', raw => this.#handleMessage(raw))
    ws.on('error', err => this.#handleDisconnect(err))
    ws.on('close', (code, reason) => {
      const text = Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason ?? '')
      this.#handleDisconnect(new BrowserEngineError(
        BROWSER_ERROR_CODES.TARGET_CLOSED,
        `CDP transport closed (code ${code}${text ? `: ${redactSensitiveText(text)}` : ''}).`,
        { retryability: 'transient' },
      ))
    })
  }

  /**
   * Attach an already-open WebSocket-like transport (used in unit tests).
   * @param {any} socket
   */
  attachSocket(socket) {
    this.#ws = socket
    socket.on('message', raw => this.#handleMessage(raw))
    socket.on('error', err => this.#handleDisconnect(err))
    socket.on('close', () => this.#handleDisconnect(new BrowserEngineError(
      BROWSER_ERROR_CODES.TARGET_CLOSED,
      'CDP transport closed.',
      { retryability: 'transient' },
    )))
  }

  noteSessionActivity(sessionId) {
    if (sessionId) this.#sessionLastSeen.set(sessionId, Date.now())
  }

  isSessionFresh(sessionId, ttlMs = SESSION_TTL_MS) {
    if (!sessionId) return false
    const seen = this.#sessionLastSeen.get(sessionId)
    return seen !== undefined && (Date.now() - seen) <= ttlMs
  }

  forgetSession(sessionId) {
    if (sessionId) this.#sessionLastSeen.delete(sessionId)
  }

  /**
   * Send a CDP command concurrently and await its correlated reply.
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {{ sessionId?: string, timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  send(method, params = {}, { sessionId, timeoutMs = this.#defaultTimeoutMs, signal } = {}) {
    if (this.#closed || !this.#ws || this.#ws.readyState !== 1) {
      const err = this.#closeError ?? new BrowserEngineError(
        BROWSER_ERROR_CODES.TARGET_CLOSED,
        `Cannot send ${method}: CDP transport is closed.`,
        { retryability: 'transient' },
      )
      return Promise.reject(err)
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Aborted')))
    }

    const id = ++this.#nextId
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId

    return new Promise((resolve, reject) => {
      let settled = false
      let onAbort
      const cleanup = () => {
        clearTimeout(timer)
        if (onAbort && signal) signal.removeEventListener('abort', onAbort)
        this.#pending.delete(id)
      }
      const finishResolve = (value) => {
        if (settled) return
        settled = true
        cleanup()
        if (sessionId) this.noteSessionActivity(sessionId)
        resolve(value)
      }
      const finishReject = (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }

      const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : this.#defaultTimeoutMs
      const timer = setTimeout(() => {
        finishReject(new BrowserEngineError(
          BROWSER_ERROR_CODES.CDP_TIMEOUT,
          `CDP command ${method} timed out after ${effectiveTimeout}ms.`,
          { retryability: 'transient', details: { method, sessionId: sessionId ?? null, timeoutMs: effectiveTimeout } },
        ))
      }, effectiveTimeout)
      timer.unref?.()

      if (signal) {
        onAbort = () => {
          finishReject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Aborted')))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      this.#pending.set(id, { method, sessionId, resolve: finishResolve, reject: finishReject })
      try {
        this.#ws.send(JSON.stringify(payload), sendErr => {
          if (sendErr) {
            finishReject(new BrowserEngineError(
              BROWSER_ERROR_CODES.TARGET_CLOSED,
              `Failed to send CDP command ${method}: ${redactSensitiveText(sendErr.message)}`,
              { retryability: 'transient', cause: sendErr },
            ))
          }
        })
      } catch (sendErr) {
        finishReject(new BrowserEngineError(
          BROWSER_ERROR_CODES.TARGET_CLOSED,
          `Failed to send CDP command ${method}: ${redactSensitiveText(sendErr?.message ?? sendErr)}`,
          { retryability: 'transient', cause: sendErr },
        ))
      }
    })
  }

  /**
   * Cancel all in-flight commands for a specific session (for example after target detach or dialog block).
   * @param {string} sessionId
   * @param {Error} error
   */
  rejectSessionPending(sessionId, error) {
    for (const entry of Array.from(this.#pending.values())) {
      if (entry.sessionId === sessionId) entry.reject(error)
    }
  }

  async close() {
    if (this.#closed) return
    this.#closed = true
    const err = new BrowserEngineError(BROWSER_ERROR_CODES.TARGET_CLOSED, 'CDP transport closed.', { retryability: 'transient' })
    this.#closeError = err
    for (const entry of Array.from(this.#pending.values())) entry.reject(err)
    this.#pending.clear()
    this.#sessionLastSeen.clear()
    const ws = this.#ws
    this.#ws = null
    if (ws) {
      try {
        if (ws.readyState === 0 || ws.readyState === 1) ws.close()
      } catch {}
    }
    this.emit('disconnected', err)
  }

  #handleMessage(raw) {
    let msg
    try {
      const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
      msg = JSON.parse(text)
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return

    if (typeof msg.id === 'number') {
      const pending = this.#pending.get(msg.id)
      if (!pending) return
      if (msg.error) {
        const errMsg = String(msg.error.message || 'CDP protocol error')
        const cdpCode = msg.error.code
        const closedSession = CLOSED_SESSION_RE.test(errMsg)
        const err = new BrowserEngineError(
          closedSession ? BROWSER_ERROR_CODES.TARGET_CLOSED : BROWSER_ERROR_CODES.INVALID_ARGUMENT,
          `${pending.method} failed: ${redactSensitiveText(errMsg)}`,
          {
            retryability: closedSession ? 'transient' : 'permanent',
            details: { method: pending.method, cdpCode, sessionId: pending.sessionId ?? null },
          },
        )
        err.cdpCode = cdpCode
        err.cdpMessage = errMsg
        pending.reject(err)
      } else {
        pending.resolve(msg.result ?? {})
      }
      return
    }

    if (typeof msg.method === 'string') {
      const evt = {
        method: msg.method,
        params: msg.params ?? {},
        sessionId: msg.sessionId ?? null,
        ts: Date.now(),
      }
      if (evt.sessionId) this.noteSessionActivity(evt.sessionId)
      if (this.#eventBuffer.length >= this.#maxBufferedEvents) {
        this.#eventBuffer.shift()
        this.#droppedEvents += 1
      }
      this.#eventBuffer.push(evt)
      this.emit('event', evt)
      this.emit(evt.method, evt.params, evt.sessionId)
    }
  }

  #handleDisconnect(err) {
    if (this.#closed) return
    this.#closed = true
    this.#closeError = err instanceof Error ? err : new BrowserEngineError(
      BROWSER_ERROR_CODES.TARGET_CLOSED,
      redactSensitiveText(String(err ?? 'CDP transport disconnected.')),
      { retryability: 'transient' },
    )
    for (const entry of Array.from(this.#pending.values())) entry.reject(this.#closeError)
    this.#pending.clear()
    this.#sessionLastSeen.clear()
    this.emit('disconnected', this.#closeError)
  }
}
