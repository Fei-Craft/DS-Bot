// Keep the dsh-session-services chunk retryable: share only an in-flight or
// fulfilled initialization, and forget a rejected attempt before surfacing it.
export function createRetryablePreparer(initialize) {
  let ready = null
  return () => {
    if (ready) return ready
    let attempt
    attempt = Promise.resolve().then(initialize).catch((error) => {
      if (ready === attempt) ready = null
      throw error
    })
    ready = attempt
    return ready
  }
}
