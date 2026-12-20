// The streaming turn's text, kept outside React state on two separate channels:
//
// - the text channel (subscribeText / getBlocks) carries the token stream itself.
//   Only StreamingRow subscribes to it, so 500 token pushes redraw one bubble and
//   never the chat list or the tail rows around it. Because the store is external,
//   a row remounted after virtualization reads the whole accumulated text back.
// - the active channel (subscribeActive / getActive) is one boolean: does any
//   attempt hold non-empty text. It flips only empty↔non-empty, so ChatView — which
//   needs it only to place the streaming seam row and the empty state — renders at
//   most twice per turn regardless of the token rate.

export interface StreamingFrame {
  sessionId?: string
  attemptId?: string
  turn?: number
  step?: number
  fenceBlock?: number
  phase?: string
  text?: string
}

type StreamingBlock = Pick<StreamingFrame, 'turn' | 'step' | 'fenceBlock'> & { key: string; text: string }
const EMPTY_BLOCKS: readonly StreamingBlock[] = []

export interface StreamingStore {
  feed(event: string, data?: StreamingFrame): void
  subscribeText(listener: () => void): () => void
  subscribeActive(listener: () => void): () => void
  getBlocks(): readonly StreamingBlock[]
  getSnapshot(): string
  getActive(): boolean
  clear(): void
}

export function createStreamingStore(sessionId: string): StreamingStore {
  const attempts = new Map<string, { turn?: number; step?: number; blocks: Map<number | undefined, StreamingBlock> }>()
  const textListeners = new Set<() => void>()
  const activeListeners = new Set<() => void>()
  let blocks = EMPTY_BLOCKS
  let active = false

  const update = (next: readonly StreamingBlock[]) => {
    if (next.length === blocks.length && next.every((block, i) => block === blocks[i])) return
    blocks = next
    const hasText = blocks.length > 0
    if (hasText !== active) {
      active = hasText
      for (const listener of activeListeners) listener()
    }
    if (hasText) for (const listener of textListeners) listener()
  }

  return {
    feed(event, data) {
      if (event === 'hello') {
        // A reconnect replays the stream from scratch: drop every partial attempt.
        attempts.clear()
        update(EMPTY_BLOCKS)
        return
      }
      if (event !== 'stream' || data?.sessionId !== sessionId || typeof data.attemptId !== 'string') return
      const attemptId = data.attemptId
      if (data.phase === 'start') {
        attempts.set(attemptId, { turn: data.turn, step: data.step, blocks: new Map() })
      } else if (typeof data.text === 'string') {
        if (data.text === '') return
        let attempt = attempts.get(attemptId)
        if (attempt === undefined) {
          attempt = { blocks: new Map() }
          attempts.set(attemptId, attempt)
        }
        const fenceBlock = data.fenceBlock !== undefined && Number.isSafeInteger(data.fenceBlock) && data.fenceBlock >= 0
          ? data.fenceBlock : undefined
        const previous = attempt.blocks.get(fenceBlock)
        attempt.blocks.set(fenceBlock, {
          key: previous?.key ?? JSON.stringify([attemptId, fenceBlock]),
          turn: attempt.turn,
          step: attempt.step,
          fenceBlock,
          text: (previous?.text ?? '') + data.text,
        })
      } else if (data.phase === 'end') attempts.delete(attemptId)
      else return
      update([...attempts.values()].flatMap(attempt => [...attempt.blocks.values()]))
    },
    subscribeText(listener) {
      textListeners.add(listener)
      return () => { textListeners.delete(listener) }
    },
    subscribeActive(listener) {
      activeListeners.add(listener)
      return () => { activeListeners.delete(listener) }
    },
    getBlocks: () => blocks,
    getSnapshot: () => blocks.map(block => block.text).join('\n\n'),
    getActive: () => active,
    clear() {
      attempts.clear()
      update(EMPTY_BLOCKS)
    },
  }
}

// Chats replace one another on the phone, so the accumulation lives in shared stores
// keyed by session: the next chat screen keeps feeding every open stream, and returning
// to a chat reads the whole text received meanwhile. A reconnect's `hello` clears them
// all before the host replay rebuilds the same baselines.
const stores = new Map<string, StreamingStore>()

export function streamingStoreFor(sessionId: string): StreamingStore {
  let store = stores.get(sessionId)
  if (store === undefined) {
    store = createStreamingStore(sessionId)
    stores.set(sessionId, store)
  }
  return store
}

export function feedStreamingStores(event: string, data?: StreamingFrame): void {
  if (event === 'hello') {
    for (const store of stores.values()) store.feed('hello')
    return
  }
  if (event !== 'stream') return
  const sessionId = data?.sessionId
  if (typeof sessionId !== 'string' || typeof data?.attemptId !== 'string') return
  streamingStoreFor(sessionId).feed(event, data)
}
