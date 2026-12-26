// Pure foreground-state and in-flight-deduped chained polling helpers.
// Kept free of React/RN imports so unit tests can exercise scheduling directly in Node.

export function isAppStateActive(state: string | null | undefined): boolean {
  return (state ?? 'active') === 'active'
}

export interface ChainedPollOptions {
  task: () => Promise<void> | void
  intervalMs: number
  immediate?: boolean
  setTimeoutFn?: typeof setTimeout
  clearTimeoutFn?: typeof clearTimeout
}

export interface ChainedPoller {
  trigger(): void
  stop(): void
}

// Schedules the next poll `intervalMs` AFTER the previous run settles, preventing
// overlapping RPC pileups on slow links. Calling `trigger()` while a run is already
// in flight coalesces into at most one immediate follow-up run once it completes.
export function startChainedPoll({
  task,
  intervalMs,
  immediate = true,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}: ChainedPollOptions): ChainedPoller {
  let stopped = false
  let running = false
  let rerun = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeoutFn(timer)
      timer = undefined
    }
  }

  const scheduleNext = () => {
    if (stopped) return
    clearTimer()
    timer = setTimeoutFn(() => {
      timer = undefined
      void run()
    }, intervalMs)
  }

  const run = async () => {
    if (stopped) return
    if (running) {
      rerun = true
      return
    }
    clearTimer()
    running = true
    try {
      await task()
    } catch {
      // Errors are handled inside `task`; keep the poll chain alive across transient failures.
    } finally {
      running = false
      if (!stopped) {
        if (rerun) {
          rerun = false
          void run()
        } else {
          scheduleNext()
        }
      } else {
        rerun = false
      }
    }
  }

  if (immediate) void run()
  else scheduleNext()

  return {
    trigger() {
      if (stopped) return
      void run()
    },
    stop() {
      stopped = true
      rerun = false
      clearTimer()
    },
  }
}
