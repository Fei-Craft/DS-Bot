const plain = text => text.replace(/^\s*#{1,6}\s+/, '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim()

// A view often opens with a line that says the card's title again. The title is drawn
// above the view, so that line goes; a view that holds nothing else keeps it.
export function viewUnderTitle(title, view) {
  if (typeof title !== 'string' || plain(title) === '' || view?.type !== 'stack' || !Array.isArray(view.children) || view.children.length < 2) return view
  const [first, ...rest] = view.children
  return first?.type === 'text' && typeof first.text === 'string' && plain(first.text) === plain(title) ? { ...view, children: rest } : view
}
