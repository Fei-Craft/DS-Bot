// The reasoning a member is producing right now, kept in memory only. A group's
// activity bar shows one line of it, and a page may ask for the whole step when a
// chip is opened. It never reaches state.json, a log or a temporary file: the map
// is dropped when the turn ends, and again when its Agent is disposed.
import { clipCodePoints } from '../shared/clip-text.js'

export const REASONING_MAX = 2000

export function createLiveReasoning({ max = REASONING_MAX } = {}) {
  const bySession = new Map()

  return {
    // A new attempt is a new step: what the model thought before does not describe it.
    start(sessionId) {
      if (typeof sessionId === 'string' && sessionId !== '') bySession.delete(sessionId)
    },
    // The step's first 2000 characters are enough for its first line and a short
    // expansion; later text would only push what it started with out of reach.
    delta(sessionId, text) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      const piece = String(text ?? '')
      if (piece === '') return
      const current = bySession.get(sessionId) ?? ''
      const next = clipCodePoints(current + piece, max)
      if (next !== current) bySession.set(sessionId, next)
    },
    clear(sessionId) {
      if (typeof sessionId === 'string' && sessionId !== '') bySession.delete(sessionId)
    },
    of(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return ''
      return bySession.get(sessionId) ?? ''
    },
    size() {
      return bySession.size
    },
  }
}
