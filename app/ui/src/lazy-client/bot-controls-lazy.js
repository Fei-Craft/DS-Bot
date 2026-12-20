// Desktop-only lazy wrapper for bot-controls.js so Bot DM inline pickers
// (ModelMenu, PermissionPicker, WorkingFolders) stay out of the eager cold-start bundle.
import { createChunkLoader, createLazyGate } from '../retryable-lazy.js'

const loadBotControls = createChunkLoader(
  () => import('../bot-controls.js'),
  'bot-controls',
)

export const BotControls = createLazyGate(loadBotControls, 'BotControls', props => Boolean(props?.bot))
