// Pure todo normalization and active-item helpers shared by todo-island.js
// and the desktop lazy wrapper (single source of truth, zero UI imports).

export function normalizeTodoItems(todos) {
  if (!Array.isArray(todos)) return []
  const items = []
  for (const item of todos) {
    if (!item || typeof item !== 'object' || typeof item.content !== 'string') continue
    const status = item.status === 'completed' || item.status === 'in_progress' ? item.status : 'pending'
    items.push({ content: item.content, status })
  }
  return items
}

export function hasActiveTodos(todos) {
  const items = normalizeTodoItems(todos)
  return items.length > 0 && items.some(item => item.status !== 'completed')
}
