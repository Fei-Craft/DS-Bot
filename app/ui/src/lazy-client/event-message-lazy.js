// Desktop-only lazy wrapper for event-message.js when imported from eager `cells.js`:
// defers watch-event transcript rendering until an `event` item actually arrives.
import { createCompactLazy } from './compact-lazy.js'

export const EventMessageRow = createCompactLazy({
  name: 'event-message',
  load: () => import('../../../../ds-bot/src/client/event-message.js'),
  chunkPattern: /\/event-message(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.EventMessageRow,
})
