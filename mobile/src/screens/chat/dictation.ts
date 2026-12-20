export type DictationPermission = 'granted' | 'denied' | 'never_ask_again'
export type DictationError = 'permission-denied' | 'permission-blocked' | 'unavailable' | 'no-speech' | 'failed'
export type DictationState = 'idle' | 'requesting' | 'starting' | 'listening' | 'finishing' | DictationError
export type DictationOutcome =
  | { kind: 'transcript'; text: string }
  | { kind: DictationError | 'cancelled' }

export const STARTING_TIMEOUT_MS = 10_000
export const FINISHING_TIMEOUT_MS = 10_000

export interface DictationSpeechBridge {
  isAvailable(): Promise<boolean>
  start(requestId: string): Promise<string | null>
  stop(): void
  cancel(): void
  onReady(listener: (requestId: string) => void): () => void
}

export interface DictationController {
  readonly state: DictationState
  isActive(): boolean
  toggle(): Promise<void>
  cancel(): void
}

export function appendTranscript(draft: string, transcript: string): string {
  const spoken = transcript.trim()
  if (spoken === '') return draft
  return draft + (draft === '' || /\s$/.test(draft) ? '' : ' ') + spoken
}

export async function runDictation({
  isAvailable,
  requestPermission,
  transcribe,
  signal,
}: {
  isAvailable: () => Promise<boolean>
  requestPermission: () => Promise<DictationPermission>
  transcribe: () => Promise<string | null>
  signal: AbortSignal
}): Promise<DictationOutcome> {
  try {
    const available = await isAvailable()
    if (signal.aborted) return { kind: 'cancelled' }
    if (!available) return { kind: 'unavailable' }
    const permission = await requestPermission()
    if (signal.aborted) return { kind: 'cancelled' }
    if (permission !== 'granted') {
      return { kind: permission === 'never_ask_again' ? 'permission-blocked' : 'permission-denied' }
    }
    const result = await transcribe()
    if (signal.aborted || result === null) return { kind: 'cancelled' }
    const text = result.trim()
    return text === '' ? { kind: 'no-speech' } : { kind: 'transcript', text }
  } catch (error) {
    if (signal.aborted) return { kind: 'cancelled' }
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'permission-denied' || code === 'unavailable' || code === 'no-speech') return { kind: code }
    return { kind: 'failed' }
  }
}

export function createDictationController({
  enabled,
  speech,
  requestPermission,
  onTranscript,
  onStateChange,
  startingTimeoutMs = STARTING_TIMEOUT_MS,
  finishingTimeoutMs = FINISHING_TIMEOUT_MS,
}: {
  enabled: boolean
  speech: DictationSpeechBridge | undefined
  requestPermission: () => Promise<DictationPermission>
  onTranscript: (text: string) => void
  onStateChange: (state: DictationState) => void
  startingTimeoutMs?: number
  finishingTimeoutMs?: number
}): DictationController {
  let state: DictationState = 'idle'
  let active: AbortController | null = null
  let stopping = false
  let watchdog: ReturnType<typeof setTimeout> | null = null
  let removeReady: (() => void) | null = null
  let nextRequestId = 0

  const clearWatchdog = () => {
    if (watchdog !== null) {
      clearTimeout(watchdog)
      watchdog = null
    }
  }

  const clearReady = () => {
    if (removeReady !== null) {
      const off = removeReady
      removeReady = null
      off()
    }
  }

  const setState = (next: DictationState) => {
    state = next
    onStateChange(next)
  }

  const armWatchdog = (request: AbortController, ms: number) => {
    clearWatchdog()
    watchdog = setTimeout(() => {
      watchdog = null
      if (active !== request) return
      clearReady()
      active = null
      stopping = false
      request.abort()
      speech?.cancel()
      setState('failed')
    }, ms)
  }

  const cancel = () => {
    clearWatchdog()
    clearReady()
    if (active !== null) {
      const current = active
      active = null
      stopping = false
      current.abort()
      speech?.cancel()
    }
    setState('idle')
  }

  const toggle = async () => {
    if (active !== null) {
      if (state === 'listening' && !stopping) {
        stopping = true
        const current = active
        setState('finishing')
        armWatchdog(current, finishingTimeoutMs)
        try {
          speech?.stop()
        } catch {
          if (active === current) {
            clearWatchdog()
            clearReady()
            active = null
            stopping = false
            current.abort()
            setState('failed')
          }
        }
      }
      return
    }
    if (!enabled) return
    const request = new AbortController()
    active = request
    stopping = false
    setState('requesting')
    const outcome = await runDictation({
      isAvailable: () => speech?.isAvailable() ?? Promise.resolve(false),
      requestPermission,
      transcribe: async () => {
        if (speech === undefined || active !== request) return null
        setState('starting')
        const requestId = String(++nextRequestId)
        clearReady()
        let removed = false
        const rawOff = speech.onReady((id: string) => {
          if (id !== requestId || active !== request) return
          if (state === 'starting') {
            clearWatchdog()
            setState('listening')
          }
        })
        const off = () => {
          if (removed) return
          removed = true
          rawOff()
        }
        removeReady = off
        armWatchdog(request, startingTimeoutMs)
        try {
          return await speech.start(requestId)
        } finally {
          if (removeReady === off) removeReady = null
          off()
          if (active === request) clearWatchdog()
        }
      },
      signal: request.signal,
    })
    if (active !== request) return
    clearWatchdog()
    clearReady()
    active = null
    stopping = false
    if (outcome.kind === 'transcript') {
      onTranscript(outcome.text)
      setState('idle')
    } else {
      setState(outcome.kind === 'cancelled' ? 'idle' : outcome.kind)
    }
  }

  return {
    get state() {
      return state
    },
    isActive: () => active !== null,
    toggle,
    cancel,
  }
}
