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
  if (typeof msg === 'string' && msg.trim() !== '') return msg.trim()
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
}

export interface AsyncActionControllerState {
  busy: boolean
  error: string | null
  canRetry: boolean
}

export interface AsyncActionController {
  getState: () => AsyncActionControllerState
  subscribe: (listener: () => void) => () => void
  execute: <T>(task: () => Promise<T>, options?: AsyncActionRunOptions) => Promise<AsyncActionResult<T>>
  retry: () => Promise<AsyncActionResult<unknown>>
  clearError: () => void
}

export function createAsyncActionController(options: {
  ownerId: string
  feedback?: FeedbackStore | null
  defaultFallback?: () => string
}): AsyncActionController {
  const { ownerId, feedback = null, defaultFallback } = options
  let inflight = 0
  let nextSeq = 0
  let failedSeq = 0
  let succeededSeq = 0
  let error: string | null = null
  let lastTask: (() => Promise<unknown>) | null = null
  let lastOptions: AsyncActionRunOptions | undefined
  let state: AsyncActionControllerState = { busy: false, error: null, canRetry: false }
  const listeners = new Set<() => void>()

  const publish = () => {
    const next: AsyncActionControllerState = {
      busy: inflight > 0,
      error,
      canRetry: lastTask !== null,
    }
    if (next.busy === state.busy && next.error === state.error && next.canRetry === state.canRetry) return
    state = next
    for (const listener of listeners) listener()
  }

  const execute = async <T,>(
    task: () => Promise<T>,
    runOptions: AsyncActionRunOptions = {},
  ): Promise<AsyncActionResult<T>> => {
    const dedupe = runOptions.dedupe !== false
    if (dedupe && inflight > 0) return { ok: false, skipped: true }
    const runSeq = ++nextSeq
    inflight += 1
    publish()
    try {
      const value = await task()
      if (runSeq > succeededSeq) succeededSeq = runSeq
      if (runSeq >= failedSeq) {
        error = null
        lastTask = null
        lastOptions = undefined
        failedSeq = 0
        feedback?.dismissByOwner(ownerId)
      }
      return { ok: true, value }
    } catch (failure) {
      const fallback = runOptions.fallback ?? defaultFallback?.() ?? 'Something went wrong'
      const normalized = normalizeActionError(failure, fallback)
      if (normalized === null) {
        return { ok: false, canceled: true }
      }
      if (runSeq > succeededSeq && runSeq >= failedSeq) {
        failedSeq = runSeq
        error = normalized
        const allowRetry = runOptions.retryable !== false
        lastTask = allowRetry ? task : null
        lastOptions = allowRetry ? runOptions : undefined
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
      inflight = Math.max(0, inflight - 1)
      publish()
    }
  }

  const retry = async (): Promise<AsyncActionResult<unknown>> => {
    if (lastTask === null) return { ok: false, skipped: true }
    return execute(lastTask, lastOptions)
  }

  const clearError = () => {
    error = null
    lastTask = null
    lastOptions = undefined
    failedSeq = 0
    feedback?.dismissByOwner(ownerId)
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
  }
}
