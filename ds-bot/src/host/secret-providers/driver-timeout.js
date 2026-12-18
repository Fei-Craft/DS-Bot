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

// Races one driver call against the host timeout and an optional AbortSignal. The driver
// promise always keeps a handler, so a late answer neither writes back nor escapes as an
// unhandled rejection.
export function withDriverTimeout(start, { providerId, signal, timeoutMs = SECRET_PROVIDER_DRIVER_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let timer
    const finish = (settle, value) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      settle(value)
    }
    const onAbort = () => finish(reject, secretResolutionAbortError())
    timer = setTimeout(() => finish(reject, secretProviderTimeoutError(providerId, timeoutMs)), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    let call
    try {
      call = Promise.resolve(start())
    } catch (error) {
      call = Promise.reject(error)
    }
    call.then(value => finish(resolve, value), error => finish(reject, error))
  })
}
