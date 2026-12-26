// Desktop-only lazy wrapper for todo-island.js: keeps `hasActiveTodos` eager while
// deferring TodoIslandPod until Classic Agent mode actually has active todos, isolating
// chunk failures inside a local compact boundary with working Retry reset.
import { hasActiveTodos } from '../../../../ds-bot/src/client/todo-island-model.js'
import { createCompactLazy } from './compact-lazy.js'

export { hasActiveTodos, normalizeTodoItems } from '../../../../ds-bot/src/client/todo-island-model.js'

export const TodoIslandPod = createCompactLazy({
  name: 'todo-island',
  load: () => import('../../../../ds-bot/src/client/todo-island.js'),
  chunkPattern: 'todo-island',
  pick: m => m.TodoIslandPod,
  shouldRender: props => hasActiveTodos(props?.todos),
})
