// The streaming turn's text, kept outside React state on two separate channels:
//
// - the text channel (subscribeText / getSnapshot) carries the token stream itself.
//   Only StreamingRow subscribes to it, so 500 token pushes redraw one bubble and
//   never the chat list or the tail rows around it. Because the store is external,
//   a row remounted after virtualization reads the whole accumulated text back.
// - the active channel (subscribeActive / getActive) is one boolean: does any
//   attempt hold non-empty text. It flips only empty↔non-empty, so ChatView — which
//   needs it only to place the streaming seam row and the empty state — renders at
//   most twice per turn regardless of the token rate.

export interface StreamingStore {
  feed(event: string, data?: { sessionId?: string; attemptId?: string; phase?: string; text?: string }): void
  subscribeText(listener: () => void): () => void
  subscribeActive(listener: () => void): () => void
  getSnapshot(): string
  getActive(): boolean
  clear(): void
}

export function createStreamingStore(sessionId: string): StreamingStore {
  // Each attempt is its own reply part; the saved message shows them as separate bubbles.
  const attempts = new Map<string, string>()
  const textListeners = new Set<() => void>()
  const activeListeners = new Set<() => void>()
  let text = ''
  let active = false

  const setActive = (next: boolean) => {
    if (next === active) return
    active = next
    for (const listener of activeListeners) listener()
    if (next) for (const listener of textListeners) listener()
  }

  const join = () => [...attempts.values()].filter(part => part !== '').join('\n\n')

  return {
    feed(event, data) {
      if (event === 'hello') {
        // A reconnect replays the stream from scratch: drop every partial attempt.
        attempts.clear()
        text = ''
        setActive(false)
        return
      }
      if (event !== 'stream' || data?.sessionId !== sessionId) return
      const attemptId = String(data.attemptId ?? '')
      if (data.phase === 'start') attempts.set(attemptId, '')
      else if (typeof data.text === 'string') attempts.set(attemptId, (attempts.get(attemptId) ?? '') + data.text)
      else if (data.phase === 'end') attempts.delete(attemptId)
      else return
      const next = join()
      const changed = next !== text
      text = next
      if (text !== '') {
        if (!active) {
          active = true
          for (const listener of activeListeners) listener()
        }
        if (changed) for (const listener of textListeners) listener()
      } else {
        if (active) {
          active = false
          for (const listener of activeListeners) listener()
        } else if (changed) {
          // An emptying stream that never showed text (a start/end pair) notifies nobody.
        }
      }
    },
    subscribeText(listener) {
      textListeners.add(listener)
      return () => { textListeners.delete(listener) }
    },
    subscribeActive(listener) {
      activeListeners.add(listener)
      return () => { activeListeners.delete(listener) }
    },
    getSnapshot: () => text,
    getActive: () => active,
    clear() {
      attempts.clear()
      text = ''
      setActive(false)
    },
  }
}
