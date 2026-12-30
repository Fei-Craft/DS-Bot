// Pure async action and feedback state core (zero react/react-native imports so
// unit tests run directly under Node).

export type FeedbackTone = 'error' | 'info' | 'success'

export interface FeedbackNotice {
  id: number
  tone: FeedbackTone
  message: string
  ownerId?: string
  onRetry?: () => void
}

export interface FeedbackStore {
  getSnapshot: () => FeedbackNotice | null
  subscribe: (listener: () => void) => () => void
  show: (notice: Omit<FeedbackNotice, 'id'>) => number
  dismiss: (id?: number) => void
  dismissByOwner: (ownerId: string) => void
}

export function createFeedbackStore(): FeedbackStore {
  let current: FeedbackNotice | null = null
  let nextId = 1
  const listeners = new Set<() => void>()
  const emit = () => { for (const listener of listeners) listener() }

  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    show: (notice) => {
      const id = nextId++
      current = { id, ...notice }
      emit()
      return id
    },
    dismiss: (id) => {
      if (current === null) return
      if (id !== undefined && current.id !== id) return
      current = null
      emit()
    },
    dismissByOwner: (ownerId) => {
      if (current === null || current.ownerId !== ownerId) return
      current = null
      emit()
    },
  }
}

export function isUnlockCanceledError(failure: unknown): boolean {
  return (failure as { code?: unknown } | null | undefined)?.code === 'unlock/canceled'
}

export function normalizeActionError(failure: unknown, fallback = 'Something went wrong'): string | null {
  if (isUnlockCanceledError(failure)) return null
  if (typeof failure === 'string') {
    const trimmed = failure.trim()
    return trimmed !== '' ? trimmed : fallback
  }
  const msg = (failure as { message?: unknown } | null | undefined)?.message
  if (typeof msg === 'string') {
    const trimmed = msg.trim()
    return trimmed !== '' ? trimmed : fallback
  }
  if (failure !== null && failure !== undefined) {
    const text = String(failure).trim()
    if (text !== '' && text !== '[object Object]') return text
  }
  return fallback
}

export interface AsyncActionResult<T = unknown> {
  ok: boolean
  canceled?: boolean
  skipped?: boolean
  value?: T
  error?: string
}

export interface AsyncActionRunOptions {
  fallback?: string
  dedupe?: boolean
  showFeedback?: boolean
  retryable?: boolean
  latestOnly?: boolean
  surfaceAfterDispose?: boolean
}

export interface AsyncActionControllerState {
  busy: boolean
  error: string | null
  canRetry: boolean
}

export interface AsyncActionController {
  getState: () => AsyncActionControllerState
  subscribe: (listener: () => void) => () => void
  execute: <T>(task: () => Promise<T>, options?: AsyncActionRunOptions, onSuccess?: (value: T) => void) => Promise<AsyncActionResult<T>>
  retry: () => Promise<AsyncActionResult<unknown>>
  clearError: () => void
  reset: () => void
  dispose: () => void
  activate: () => void
  isDisposed: () => boolean
}

/**
 * Creates a single-lane async action controller with one error slot and one
 * feedback `ownerId`. Use separate controllers for independent concurrent
 * actions whose errors or feedback banners should not supersede each other;
 * `dedupe: false` is intended for overlapping invocations within the same lane
 * (such as reloads or sequential form-field edits).
 */
export function createAsyncActionController(options: {
  ownerId: string
  feedback?: FeedbackStore | null
  defaultFallback?: () => string
  translateError?: (message: string) => string
  onUnmountedError?: (message: string) => void
}): AsyncActionController {
  const { ownerId, feedback = null, defaultFallback, translateError, onUnmountedError } = options
  const activeRuns = new Set<number>()
  let nextSeq = 0
  let failedSeq = 0
  let succeededSeq = 0
  let minAcceptSeq = 0
  let resetSeq = 0
  let disposed = false
  let error: string | null = null
  let lastTask: (() => Promise<unknown>) | null = null
  let lastOptions: AsyncActionRunOptions | undefined
  let lastOnSuccess: ((value: unknown) => void) | undefined
  let state: AsyncActionControllerState = { busy: false, error: null, canRetry: false }
  const listeners = new Set<() => void>()

  const publish = () => {
    if (disposed) return
    const next: AsyncActionControllerState = {
      busy: activeRuns.size > 0,
      error,
      canRetry: lastTask !== null,
    }
    if (next.busy === state.busy && next.error === state.error && next.canRetry === state.canRetry) return
    state = next
    for (const listener of listeners) listener()
  }

  const formatFailure = (failure: unknown, runOptions: AsyncActionRunOptions): string | null => {
    const fallback = runOptions.fallback ?? defaultFallback?.() ?? 'Something went wrong'
    const raw = normalizeActionError(failure, fallback)
    if (raw === null) return null
    return translateError && raw !== fallback ? translateError(raw) : raw
  }

  const execute = async <T,>(
    task: () => Promise<T>,
    runOptions: AsyncActionRunOptions = {},
    onSuccess?: (value: T) => void,
  ): Promise<AsyncActionResult<T>> => {
    if (disposed) return { ok: false, skipped: true }
    const dedupe = runOptions.dedupe !== false
    if (dedupe && activeRuns.size > 0) return { ok: false, skipped: true }
    const runSeq = ++nextSeq
    activeRuns.add(runSeq)
    publish()
    let succeeded = false
    let value!: T
    try {
      value = await task()
      if (disposed || runSeq <= minAcceptSeq) return { ok: false, skipped: true }
      if (runOptions.latestOnly === true && runSeq < Math.max(succeededSeq, failedSeq)) {
        return { ok: false, skipped: true }
      }
      if (runSeq > succeededSeq) succeededSeq = runSeq
      if (runSeq >= failedSeq) {
        error = null
        lastTask = null
        lastOptions = undefined
        lastOnSuccess = undefined
        feedback?.dismissByOwner(ownerId)
      }
      succeeded = true
    } catch (failure) {
      if (runSeq <= resetSeq) return { ok: false, skipped: true }
      if (disposed) {
        if (runOptions.surfaceAfterDispose !== true) return { ok: false, skipped: true }
        const normalized = formatFailure(failure, runOptions)
        if (normalized === null) return { ok: false, canceled: true }
        if (feedback) {
          feedback.show({ tone: 'error', message: normalized })
        } else {
          onUnmountedError?.(normalized)
        }
        return { ok: false, error: normalized }
      }
      if (runSeq <= minAcceptSeq) return { ok: false, skipped: true }
      const normalized = formatFailure(failure, runOptions)
      if (normalized === null) {
        return { ok: false, canceled: true }
      }
      const staleAfterSuccess = runOptions.latestOnly === true && runSeq <= succeededSeq
      if (!staleAfterSuccess && runSeq >= failedSeq) {
        failedSeq = runSeq
        error = normalized
        const allowRetry = runOptions.retryable !== false
        lastTask = allowRetry ? task : null
        lastOptions = allowRetry ? runOptions : undefined
        lastOnSuccess = allowRetry ? (onSuccess as ((value: unknown) => void) | undefined) : undefined
        if (runOptions.showFeedback !== false) {
          feedback?.show({
            tone: 'error',
            message: normalized,
            ownerId,
            ...(allowRetry ? { onRetry: () => { void retry() } } : {}),
          })
        }
      }
      return { ok: false, error: normalized }
    } finally {
      activeRuns.delete(runSeq)
      publish()
    }
    if (succeeded) {
      onSuccess?.(value)
      return { ok: true, value }
    }
    return { ok: false, skipped: true }
  }

  const retry = async (): Promise<AsyncActionResult<unknown>> => {
    if (disposed || lastTask === null) return { ok: false, skipped: true }
    return execute(lastTask, lastOptions, lastOnSuccess)
  }

  const clearError = () => {
    if (disposed) return
    error = null
    lastTask = null
    lastOptions = undefined
    lastOnSuccess = undefined
    feedback?.dismissByOwner(ownerId)
    publish()
  }

  const reset = () => {
    if (disposed) return
    resetSeq = nextSeq
    minAcceptSeq = nextSeq
    activeRuns.clear()
    error = null
    lastTask = null
    lastOptions = undefined
    lastOnSuccess = undefined
    feedback?.dismissByOwner(ownerId)
    publish()
  }

  const dispose = () => {
    disposed = true
    minAcceptSeq = nextSeq
    activeRuns.clear()
    error = null
    lastTask = null
    lastOptions = undefined
    lastOnSuccess = undefined
    feedback?.dismissByOwner(ownerId)
  }

  const activate = () => {
    if (!disposed) return
    disposed = false
    publish()
  }

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    execute,
    retry,
    clearError,
    reset,
    dispose,
    activate,
    isDisposed: () => disposed,
  }
}
