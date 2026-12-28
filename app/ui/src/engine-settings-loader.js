// Loads the engine settings chunk once, for the Settings window (settings-entry-lazy.js) and
// the `ds-bot.engine-settings` plugin (main.js). It stands apart from the window's entry
// because main.js needs it at start and the entry can wait.
import { createChunkLoader } from './retryable-lazy.js'

const loadEngineSettingsBridgeRaw = createChunkLoader(
  () => import('./engine-settings-bridge.js'),
  /\/engine-settings-bridge(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
let cachedEngineSettingsBridge = null
export function loadEngineSettingsBridgeChunk(attempt = 0) {
  if (cachedEngineSettingsBridge !== null) return Promise.resolve(cachedEngineSettingsBridge)
  return loadEngineSettingsBridgeRaw(attempt).then((mod) => {
    cachedEngineSettingsBridge = mod
    return mod
  })
}
