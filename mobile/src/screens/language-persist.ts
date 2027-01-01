import { writePrefs } from '../store.ts'
import { getLang, getLangLoadError, selectLang, t, type LangPref } from '../ui/i18n.ts'

export interface LanguageError {
  id: LangPref
  message: string
}

let persistError: LanguageError | null = null
let persistSeq = 0
const persistErrorListeners = new Set<() => void>()

export function extractErrorDetail(err: unknown): string {
  return err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : ''
}

function setPersistError(next: LanguageError | null): void {
  if (persistError === next) return
  persistError = next
  persistErrorListeners.forEach(listener => listener())
}

export function onPersistErrorChange(listener: () => void): () => void {
  persistErrorListeners.add(listener)
  return () => { persistErrorListeners.delete(listener) }
}

export function readPersistError(): LanguageError | null {
  return persistError !== null && persistError.id === getLang() ? persistError : null
}

export function readLoadError(): LanguageError | null {
  const err = getLangLoadError()
  return err ? { id: err.pref, message: err.message || t('Something went wrong') } : null
}

export function readLanguageError(): LanguageError | null {
  return readLoadError() ?? readPersistError()
}

interface PendingPersist {
  next: LangPref
  seq: number
  resolve: (ok: boolean) => void
}

let persistInFlight = false
let queuedPersist: PendingPersist | null = null
const persistSettledListeners = new Set<() => void>()

export function isLanguagePersistInFlight(): boolean {
  return persistInFlight || queuedPersist !== null
}

export function onLanguagePersistSettled(listener: () => void): () => void {
  persistSettledListeners.add(listener)
  return () => { persistSettledListeners.delete(listener) }
}

function drainPersistQueue(): void {
  if (persistInFlight || queuedPersist === null) return
  const task = queuedPersist
  queuedPersist = null
  persistInFlight = true
  void writePrefs({ lang: task.next }).then(
    () => {
      let ok = false
      if (persistSeq === task.seq) {
        if (persistError !== null) setPersistError(null)
        ok = true
      }
      persistInFlight = false
      drainPersistQueue()
      if (!isLanguagePersistInFlight()) {
        persistSettledListeners.forEach(listener => listener())
      }
      task.resolve(ok)
    },
    (err: unknown) => {
      if (persistSeq === task.seq) {
        const detail = extractErrorDetail(err)
        setPersistError({ id: task.next, message: detail || t('Something went wrong') })
      }
      persistInFlight = false
      drainPersistQueue()
      if (!isLanguagePersistInFlight()) {
        persistSettledListeners.forEach(listener => listener())
      }
      task.resolve(false)
    },
  )
}

export function persistLanguagePref(next: LangPref): Promise<boolean> {
  const seq = ++persistSeq
  setPersistError(null)
  return new Promise<boolean>(resolve => {
    if (queuedPersist !== null) {
      queuedPersist.resolve(false)
    }
    queuedPersist = { next, seq, resolve }
    drainPersistQueue()
  })
}

export function selectAndPersistLang(next: LangPref): Promise<boolean> {
  return selectLang(next, {
    onBeforeNotify: committed => {
      void persistLanguagePref(committed)
    },
  })
}
