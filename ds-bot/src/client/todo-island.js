// Session todo list pod rendered inside DynamicIsland.
// Keeps progress and checklist state inside the single top glass carrier instead of
// stacking ad-hoc status docks above the composer.
import { createElement as h } from 'react'
import { CheckIcon, ListCheckIcon } from './icons.js'
import { IslandPanel, IslandPod } from './ui/island.js'
import { t } from './i18n.js'
import { normalizeTodoItems } from './todo-island-model.js'

export { hasActiveTodos, normalizeTodoItems } from './todo-island-model.js'

export function TodoIslandPod({ todos, open = false, onToggle }) {
  const items = normalizeTodoItems(todos)
  const activeItems = items.filter(item => item.status !== 'completed')
  if (items.length === 0 || activeItems.length === 0) return null

  const doneCount = items.length - activeItems.length
  const inProgressItem = items.find(item => item.status === 'in_progress')
  const currentItem = inProgressItem ?? activeItems[0]
  const summary = currentItem?.content || t('Tasks')

  return h(IslandPod, {
    icon: h(ListCheckIcon),
    label: summary,
    count: `${doneCount}/${items.length}`,
    open,
    onClick: onToggle,
    barClassName: 'bt-todo-island-bar',
    barAttrs: {
      'data-todo-island': '',
      'data-active': inProgressItem ? '' : undefined,
    },
    panel: h(IslandPanel, { label: t('Tasks'), className: 'bt-todo-island-panel' },
      h('ul', { className: 'bt-todo-island-list', role: 'list' },
        items.map((item, index) => h('li', {
          key: `${index}:${item.content}`,
          className: 'bt-todo-island-item',
          'data-status': item.status,
        },
        h('span', { className: 'bt-todo-island-mark', 'aria-hidden': true },
          item.status === 'completed' ? h(CheckIcon) : null),
        h('span', { className: 'bt-todo-island-text' }, item.content))))),
  })
}
