// A plugin driver is third-party code: the host never waits on it longer than this, and a
// caller that gives up (abort, invalidate, timeout) settles at once. An answer that arrives
// later is dropped by the caller's own generation checks.
export const SECRET_PROVIDER_DRIVER_TIMEOUT_MS = 45_000

export function secretResolutionAbortError() {
  return Object.assign(new Error('Secret resolution was aborted.'), { code: 'ABORT_ERR', name: 'AbortError' })
}

export function secretProviderTimeoutError(providerId, timeoutMs = SECRET_PROVIDER_DRIVER_TIMEOUT_MS) {
  return Object.assign(new Error(`Secret provider "${providerId}" did not answer within ${timeoutMs}ms.`), { code: 'SECRET_PROVIDER_TIMEOUT' })
}

// Races one driver call against the host timeout and an optional AbortSignal. Creates a
// per-call AbortController passed to `start(driverSignal)` so both caller aborts and host
// timeouts immediately abort the driver's AbortSignal. The driver promise always keeps a
// handler, so a late answer neither writes back nor escapes as an unhandled rejection;
// callers with side effects (such as unlock) can pass onLateResolve to undo a session
// that finished after abort or timeout.
export function withDriverTimeout(start, { providerId, signal, driverAbortSignal, timeoutMs = SECRET_PROVIDER_DRIVER_TIMEOUT_MS, onLateResolve } = {}) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController()
    let timer
    let settled = false
    const finish = (settle, value) => {
      if (settled) return false
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      driverAbortSignal?.removeEventListener('abort', onDriverAbort)
      settle(value)
      return true
    }
    const abortDriver = (reason) => {
      if (!controller.signal.aborted) {
        try { controller.abort(reason) } catch { /* ignore driver abort listener errors */ }
      }
    }
    const onDriverAbort = () => {
      abortDriver(secretResolutionAbortError())
    }
    const onAbort = () => {
      const error = secretResolutionAbortError()
      finish(reject, error)
      abortDriver(error)
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    if (driverAbortSignal?.aborted) {
      onDriverAbort()
    } else {
      driverAbortSignal?.addEventListener('abort', onDriverAbort, { once: true })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      const error = secretProviderTimeoutError(providerId, timeoutMs)
      finish(reject, error)
      abortDriver(error)
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    let call
    try {
      call = Promise.resolve(start(controller.signal))
    } catch (error) {
      call = Promise.reject(error)
    }
    call.then(
      (value) => {
        if (!finish(resolve, value) && typeof onLateResolve === 'function') {
          try { onLateResolve(value) } catch { /* ignore late cleanup error */ }
        }
      },
      (error) => { finish(reject, error) },
    )
  })
}
