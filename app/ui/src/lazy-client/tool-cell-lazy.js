// Desktop-only retryable lazy wrapper for tool-cell.js so Bot tool-call rendering
// and its exclusive sub-card wrappers stay out of cold-start JS until a tool row mounts.
import { createCompactLazy } from './compact-lazy.js'

export const TOOL_ROSTER_FIELDS = ['ready', 'bots', 'byId', 'rooms', 'roomsById', 'exchangeTurns', 'prefs', 'readOnly', 'closedCards', 'closedCardSeqs', 'resolvedViews', 'resolvedViewsRev', 'questions', 'views', 'secrets', 'secretRequests', 'connectors', 'connectorRequests', 'mailRequests', 'browser', 'computer']

export const ToolCell = createCompactLazy({
  name: 'tool-cell',
  load: () => import('../../../../ds-bot/src/client/tool-cell.js'),
  chunkPattern: /\/tool-cell(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.ToolCell,
})
