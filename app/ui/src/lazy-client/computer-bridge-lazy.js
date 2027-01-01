// Desktop-only retryable lazy gate for computer-bridge.js: stays idle without fetching
// the bridge chunk while Computer Use is disabled and no lease/wait is active.
import { createChunkLoader } from '../retryable-lazy.js'

const loadBridgeChunk = createChunkLoader(
  () => import('../../../../ds-bot/src/client/computer-bridge.js'),
  /\/computer-bridge(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedMod = null
let inflightMod = null
let loadAttempt = 0

function loadBridge() {
  if (cachedMod !== null) return Promise.resolve(cachedMod)
  if (inflightMod === null) {
    const attempt = loadAttempt
    inflightMod = loadBridgeChunk(attempt)
      .then((mod) => {
        cachedMod = mod
        return mod
      })
      .catch((err) => {
        loadAttempt = attempt + 1
        throw err
      })
      .finally(() => {
        inflightMod = null
      })
  }
  return inflightMod
}

function isBridgeActive(store) {
  if (store?.roster?.getSnapshot?.()?.computer?.enabled === true) return true
  const live = store?.computer?.getSnapshot?.()
  if ((live?.leases?.length ?? 0) > 0) return true
  return Object.values(live?.bots ?? {}).some(entry => entry?.waitingFor === 'user-idle')
}

export function startComputerBridge(options) {
  const { store, appComputer = globalThis.dsBotApp } = options ?? {}
  if (!appComputer) return () => {}
  if (cachedMod !== null) return cachedMod.startComputerBridge(options)

  let stopped = false
  let started = false
  let realStop = null
  let unsubRoster = null
  let unsubComputer = null
  let retryTimer = 0

  const detachWatchers = () => {
    unsubRoster?.()
    unsubRoster = null
    unsubComputer?.()
    unsubComputer = null
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = 0
    }
  }

  const check = () => {
    if (stopped || started || !isBridgeActive(store)) return
    started = true
    void loadBridge().then((mod) => {
      if (stopped) return
      detachWatchers()
      realStop = mod.startComputerBridge(options)
    }).catch(() => {
      if (stopped) return
      started = false
      if (!retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = 0
          check()
        }, 2000)
        retryTimer?.unref?.()
      }
    })
  }

  unsubRoster = store?.roster?.subscribe?.(check) ?? null
  unsubComputer = store?.computer?.subscribe?.(check) ?? null
  check()

  return () => {
    stopped = true
    detachWatchers()
    realStop?.()
    realStop = null
  }
}
